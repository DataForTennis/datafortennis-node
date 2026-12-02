const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { inspect } = require('node:util');

const { Transport } = require('../dist/cjs/transport.js');
const {
  APIError, AmbiguousIdentityError, AuthenticationError, AuthorizationError, ConflictError,
  NotFoundError, ProtocolError, QuotaExceededError, RateLimitError, RequestAbortedError,
  ServerError, TimeoutError, TransportError,
} = require('../dist/cjs/errors.js');

const KEY = 'dft_test_transport_fixture';
const READ = { method: 'GET', path: '/v1/players', auth: 'required', idempotency: 'optional' };
const DOWNLOAD = { method: 'GET', path: '/v1/exports/exp_fixture/files/fil_fixture', auth: 'required' };
const OK = {
  data: [], page: { limit: 1, next_cursor: null },
  meta: { release_id: 'test-release', epoch: '3', schema_version: '1.9.0' }, error: null,
};

function failure(status, code, headers = {}) {
  return Response.json({
    data: null, page: null, meta: null,
    error: { code, request_id: 'req_42', message: `ignored detail ${KEY}` },
  }, { status, headers });
}

function simulated(respond, options = {}) {
  const calls = [];
  const transport = new Transport({
    apiKey: KEY, ...options,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      return respond(request, calls.length);
    },
  });
  return { transport, calls };
}

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('real HTTP sends the private credential and leaves public coverage credential-free', async (t) => {
  const calls = [];
  const baseUrl = await listen(t, (req, res) => {
    calls.push(req);
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Operation-Id': 'op-42' });
    res.end(JSON.stringify(OK));
  });
  const transport = new Transport({ apiKey: KEY, baseUrl });
  const result = await transport.json({ ...READ, query: new URLSearchParams({ q: 'a & b', limit: '1' }) });
  await transport.json({ method: 'GET', path: '/v1/coverage/summary', auth: 'none' });

  assert.deepEqual(result, { body: OK, response: { status: 200, operationId: 'op-42' } });
  assert.equal(calls[0].url, '/v1/players?q=a+%26+b&limit=1');
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.match(calls[0].headers['user-agent'], /^datafortennis-(?:node|typescript)\//);
  assert.equal(calls[1].url, '/v1/coverage/summary');
  assert.equal(calls[1].headers.authorization, undefined);
  assert.equal(calls[1].headers['idempotency-key'], undefined);
});

test('real HTTP reports a redirect without contacting its destination', async (t) => {
  let destinationCalls = 0;
  let originCalls = 0;
  const destination = await listen(t, (_, res) => { ++destinationCalls; res.end(); });
  const baseUrl = await listen(t, (_, res) => {
    ++originCalls;
    res.writeHead(307, { Location: `${destination}/ignored?fixture=${KEY}` }).end();
  });
  const transport = new Transport({ apiKey: KEY, baseUrl });
  await assert.rejects(transport.json(READ), error => {
    assert.ok(error instanceof APIError);
    assert.equal(error.status, 307);
    assert.doesNotMatch(inspect(error), new RegExp(KEY));
    return true;
  });
  assert.equal(originCalls, 1);
  assert.equal(destinationCalls, 0);
});

test('rejects invalid origins and paths before invoking fetch', async () => {
  for (const baseUrl of [
    'http://example.test', 'http://localhost.example.test', 'https://user@example.test',
    'https://example.test/.', 'https://example.test/base', 'https://example.test?',
    'https://example.test#', 'https:\\example.test',
  ]) assert.throws(() => new Transport({ baseUrl }), TypeError);

  const { transport, calls } = simulated(() => Response.json(OK));
  for (const path of ['https://else.test', '//else.test/', '/v1/../else', '/v1/%2e%2e', '/v1?x=y', '/v1/#x']) {
    await assert.rejects(transport.json({ ...READ, path }), TypeError);
  }
  assert.equal(calls.length, 0);
});

test('reads credentials from the environment only for the canonical API origin', async (t) => {
  const previous = process.env.DATAFORTENNIS_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.DATAFORTENNIS_API_KEY;
    else process.env.DATAFORTENNIS_API_KEY = previous;
  });
  process.env.DATAFORTENNIS_API_KEY = 'test-environment-key';
  const { transport, calls } = simulated(() => Response.json(OK), { apiKey: undefined });
  await transport.json({ method: 'GET', path: '/v1/coverage/summary', auth: 'none' });
  await transport.json(READ);
  assert.equal(calls[0].headers.get('Authorization'), null);
  assert.equal(calls[1].headers.get('Authorization'), 'Bearer test-environment-key');

  const canonical = simulated(() => Response.json(OK), {
    apiKey: undefined, baseUrl: 'https://API.DATAFORTENNIS.COM:443/',
  });
  await canonical.transport.json(READ);
  assert.equal(canonical.calls[0].headers.get('Authorization'), 'Bearer test-environment-key');

  for (const baseUrl of ['https://development.example.test', 'http://127.0.0.1:8080']) {
    const custom = simulated(() => Response.json(OK), { apiKey: undefined, baseUrl });
    await assert.rejects(custom.transport.json(READ), { name: 'AuthenticationError', code: 'MISSING_API_KEY' });
    assert.equal(custom.calls.length, 0);

    const explicit = simulated(() => Response.json(OK), { baseUrl });
    await explicit.transport.json(READ);
    assert.equal(explicit.calls[0].headers.get('Authorization'), `Bearer ${KEY}`);
  }
  delete process.env.DATAFORTENNIS_API_KEY;
  const absent = simulated(() => Response.json(OK), { apiKey: undefined });
  await assert.rejects(absent.transport.json(READ), { name: 'AuthenticationError', code: 'MISSING_API_KEY' });
  assert.equal(absent.calls.length, 0);
  assert.throws(() => new Transport({ apiKey: 'key\r\n' }), TypeError);
});

test('an explicit null key disables the inherited credential', async (t) => {
  const previous = process.env.DATAFORTENNIS_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.DATAFORTENNIS_API_KEY;
    else process.env.DATAFORTENNIS_API_KEY = previous;
  });
  process.env.DATAFORTENNIS_API_KEY = 'test-environment-key';
  const { transport, calls } = simulated(() => Response.json(OK), { apiKey: null });
  await assert.rejects(transport.json(READ), { name: 'AuthenticationError', code: 'MISSING_API_KEY' });
  assert.equal(calls.length, 0);
  await transport.json({ method: 'GET', path: '/v1/coverage/summary', auth: 'none' });
  assert.equal(calls[0].headers.get('Authorization'), null);
});

test('retries eligible reads with a stable key and allocates a new key for a new read', async () => {
  const { transport, calls } = simulated((_, attempt) => {
    if (attempt === 1) return failure(503, 'UNAVAILABLE', { 'Retry-After': '0' });
    if (attempt === 2) return failure(429, 'RATE_LIMIT', { 'Retry-After': '0' });
    return Response.json(OK);
  });
  await transport.json(READ);
  await transport.json(READ);
  const keys = calls.map(request => request.headers.get('Idempotency-Key'));
  assert.match(keys[0], /^[a-f0-9-]{36}$/);
  assert.deepEqual(keys.slice(0, 3), [keys[0], keys[0], keys[0]]);
  assert.notEqual(keys[0], keys[3]);
});

test('retries a public read without creating an idempotency key', async () => {
  const { transport, calls } = simulated((_, attempt) => attempt === 1
    ? failure(503, 'UNAVAILABLE', { 'Retry-After': '0' }) : Response.json(OK));
  await transport.json({ method: 'GET', path: '/v1/coverage/summary', auth: 'none' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(request => !request.headers.has('Idempotency-Key')));
});

test('fails an unkeyed GET, POST, DELETE or download without replay and redacts network errors', async () => {
  const { transport, calls } = simulated(() => { throw new Error(KEY); });
  for (const plan of [
    { ...READ, idempotency: 'none' },
    { ...READ, method: 'POST', path: '/v1/exports', idempotency: 'required', idempotencyKey: 'fixed-key' },
    { ...READ, method: 'DELETE', idempotency: 'none' },
  ]) {
    const before = calls.length;
    await assert.rejects(transport.json(plan), error => error instanceof TransportError && !inspect(error).includes(KEY));
    assert.equal(calls.length, before + 1);
  }
  await assert.rejects(transport.download(DOWNLOAD), TransportError);
  assert.equal(calls.length, 4);
});

test('bounds serialized writes and requires the caller export key on create', async () => {
  const { transport, calls } = simulated(async request => {
    assert.equal(request.headers.get('Content-Type'), 'application/json');
    assert.deepEqual(await request.json(), { family: 'points', format: 'ndjson' });
    return Response.json({ ...OK, data: {} }, { status: 202 });
  });
  const plan = { method: 'POST', path: '/v1/exports', auth: 'required', idempotency: 'required' };
  await assert.rejects(transport.json(plan), TypeError);
  await assert.rejects(transport.json({ ...plan, idempotencyKey: 'bad\nheader' }), TypeError);
  await assert.rejects(transport.json({ ...plan, idempotencyKey: 'fixed-key', body: 'é'.repeat(4096) }), TypeError);
  assert.equal(calls.length, 0);

  const result = await transport.json({ ...plan, idempotencyKey: 'fixed-key', body: { family: 'points', format: 'ndjson' } });
  assert.equal(result.response.status, 202);
  assert.equal(calls[0].headers.get('Idempotency-Key'), 'fixed-key');
});

test('maps HTTP failures to typed errors with safe IDs and retry hints', async () => {
  for (const [status, code, Kind] of [
    [401, 'UNAUTHORIZED', AuthenticationError], [403, 'PLAN_REQUIRED', AuthorizationError],
    [404, 'NOT_FOUND', NotFoundError], [409, 'NEW_IDEMPOTENCY_KEY_REQUIRED', ConflictError],
    [429, 'PERIOD_QUOTA_EXCEEDED', QuotaExceededError], [429, 'QUOTA_LIMIT', QuotaExceededError],
    [429, 'UNKNOWN_LIMIT', RateLimitError], [503, 'UNAVAILABLE', ServerError],
  ]) {
    const { transport, calls } = simulated(() => failure(status, code, { 'Retry-After': '60' }));
    await assert.rejects(transport.json(READ), error => {
      assert.ok(error instanceof Kind);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.equal(error.requestId, 'req_42');
      assert.equal(error.retryAfterMs, 60_000);
      assert.doesNotMatch(inspect(error), new RegExp(KEY));
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('retains the compact Free error code and header request ID', async () => {
  const { transport } = simulated(() => Response.json({ code: 'ONBOARDING_RATE_LIMIT' }, {
    status: 429, headers: { 'X-Request-Id': 'req-free', 'Retry-After': '30' },
  }));
  await assert.rejects(transport.json({ method: 'GET', path: '/onboarding/v1/tournament', auth: 'required' }), {
    name: 'RateLimitError', status: 429, code: 'ONBOARDING_RATE_LIMIT', requestId: 'req-free', retryAfterMs: 30_000,
  });
});

test('does not retry before an HTTP-date review window', async () => {
  const date = new Date(Date.now() + 90_000).toUTCString();
  const { transport, calls } = simulated(() => failure(503, 'UNAVAILABLE', { 'Retry-After': date }));
  await assert.rejects(transport.json(READ), error => error instanceof ServerError
    && error.retryAfterMs >= 85_000 && error.retryAfterMs <= 90_000);
  assert.equal(calls.length, 1);
});

test('projects only documented identity candidates from a conflict', async () => {
  const ownId = 'ply_1a2b3c4d-1234-41ab-a9cd-0123456789ab';
  const { transport } = simulated(() => Response.json({
    ...OK,
    data: [{ index: 2, status: 'ambiguous', own_ids: [ownId], internal: KEY }],
    error: { code: 'AMBIGUOUS_IDENTITY', request_id: 'req-id', message: KEY },
  }, { status: 409 }));
  await assert.rejects(transport.json({ ...READ, method: 'POST', path: '/v1/identity/resolve' }), error => {
    assert.ok(error instanceof AmbiguousIdentityError);
    assert.deepEqual(error.results, [{ index: 2, status: 'ambiguous', ownIds: [ownId] }]);
    assert.doesNotMatch(inspect(error), new RegExp(KEY));
    return true;
  });
});

test('drops oversized error bodies and rejects oversized success bodies with stream cancellation', async () => {
  for (const status of [200, 403]) {
    let cancelled = false;
    const source = new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode('abcdefghij')); },
      cancel() { cancelled = true; },
    });
    const { transport } = simulated(() => new Response(source, {
      status, headers: { 'X-Request-Id': KEY },
    }), { maxResponseBytes: 16 });
    const expected = status === 200 ? ProtocolError : AuthorizationError;
    await assert.rejects(transport.json(READ), error => {
      assert.ok(error instanceof expected);
      assert.equal(error.requestId, undefined);
      assert.doesNotMatch(inspect(error), new RegExp(KEY));
      return true;
    });
    assert.equal(cancelled, true);
  }
});

test('rejects invalid UTF-8 success JSON', async () => {
  const invalid = Uint8Array.from([0x22, 0xff, 0x22]);
  const { transport } = simulated(() => new Response(invalid));
  await assert.rejects(transport.json(READ), ProtocolError);
});

test('applies the deadline while waiting for JSON body bytes', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const { transport, calls } = simulated(() => new Response(stream));
  await assert.rejects(transport.json({ ...READ, timeoutMs: 50 }), TimeoutError);
  assert.equal(calls.length, 1);
  assert.equal(cancelled, true);
});

test('one deadline covers multiple attempts of the same request', async () => {
  const { transport, calls } = simulated(async (_, attempt) => {
    await new Promise(resolve => setTimeout(resolve, 110));
    return attempt === 1 ? failure(503, 'UNAVAILABLE', { 'Retry-After': '0' }) : Response.json(OK);
  });
  await assert.rejects(transport.json({ ...READ, timeoutMs: 180 }), TimeoutError);
  assert.equal(calls.length, 2);
});

test('caller cancellation interrupts a fetch that returns late and discards its body', async () => {
  const controller = new AbortController();
  let reply;
  let cancelled = false;
  const { transport, calls } = simulated(() => new Promise(resolve => { reply = resolve; }));
  const pending = transport.json({ ...READ, signal: controller.signal });
  controller.abort(new Error(KEY));
  await assert.rejects(pending, error => error instanceof RequestAbortedError && !inspect(error).includes(KEY));
  reply(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(cancelled, true);
});

test('real HTTP exposes download bytes before the response finishes and close cancels them', { timeout: 5000 }, async (t) => {
  let headers;
  let closed;
  const finished = new Promise(resolve => { closed = resolve; });
  const baseUrl = await listen(t, (req, res) => {
    headers = req.headers;
    res.once('close', closed);
    res.writeHead(206, {
      'Content-Type': 'application/x-ndjson; charset=UTF-8', 'Content-Range': 'bytes 4-9/10',
      'Content-Length': '6', 'Accept-Ranges': 'bytes', ETag: '"fixture"', 'X-Operation-Id': 'op-export',
    });
    res.write('abc');
  });
  const transport = new Transport({ apiKey: KEY, baseUrl });
  const file = await transport.download({ ...DOWNLOAD, range: 'bytes=4-', ifMatch: '"fixture"' });
  const reader = file.body.getReader();
  try {
    assert.equal(headers.range, 'bytes=4-');
    assert.equal(headers['if-match'], '"fixture"');
    assert.equal(headers['accept-encoding'], 'identity');
    assert.equal(headers['idempotency-key'], undefined);
    assert.deepEqual([file.status, file.contentType, file.contentLength, file.contentRange, file.etag, file.operationId],
      [206, 'application/x-ndjson', 6, 'bytes 4-9/10', '"fixture"', 'op-export']);
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'abc');
    await file.close();
    await file.close();
    await finished;
    assert.equal((await reader.read()).done, true);
  } finally {
    reader.releaseLock();
    await file.close();
  }
});

test('real HTTP reuses the connection after an export is read to EOF', { timeout: 5000 }, async (t) => {
  const sockets = [];
  const baseUrl = await listen(t, (req, res) => {
    sockets.push(req.socket);
    res.writeHead(206, {
      'Content-Type': 'application/x-ndjson', 'Content-Range': 'bytes 4-6/10', 'Content-Length': '3',
    }).end('abc');
  });
  const transport = new Transport({ apiKey: KEY, baseUrl });
  const plan = { ...DOWNLOAD, range: 'bytes=4-6' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await transport.download(plan);
    assert.equal(await new Response(file.body).text(), 'abc');
    await file.close();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0], sockets[1]);
});

test('real HTTP surfaces an interrupted export after delivering the first bytes', { timeout: 5000 }, async (t) => {
  let upstream;
  const baseUrl = await listen(t, (_, res) => {
    upstream = res;
    res.writeHead(206, {
      'Content-Type': 'application/x-ndjson', 'Content-Range': 'bytes 4-9/10', 'Content-Length': '6',
    }).write('abc');
  });
  const transport = new Transport({ apiKey: KEY, baseUrl });
  const file = await transport.download({ ...DOWNLOAD, range: 'bytes=4-9' });
  const reader = file.body.getReader();
  try {
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'abc');
    upstream.destroy();
    await assert.rejects(reader.read(), TransportError);
  } finally {
    reader.releaseLock();
    await file.close();
  }
});

test('validates suffix ranges without rounding large offsets', async () => {
  const { transport } = simulated(() => new Response('abc', {
    status: 206,
    headers: {
      'Content-Type': 'application/vnd.apache.parquet', 'Content-Length': '3',
      'Content-Range': 'bytes 1234567890123456788997-1234567890123456788999/1234567890123456789000',
    },
  }));
  const file = await transport.download({ ...DOWNLOAD, range: 'bytes=-3' });
  assert.equal(file.contentLength, 3);
  assert.equal(await new Response(file.body).text(), 'abc');
});

test('rejects an incorrect export representation before giving access to its body', async () => {
  for (const [range, status, headers] of [
    ['bytes=4-7', 200, {}], [undefined, 206, { 'Content-Range': 'bytes 4-7/10' }],
    ['bytes=4-7', 206, { 'Content-Range': 'bytes 0-3/10' }],
    ['bytes=4-7', 206, { 'Content-Range': 'bytes 4-7/10', 'Content-Encoding': 'gzip' }],
    ['bytes=4-7', 206, { 'Content-Range': 'bytes 4-7/10', 'Content-Length': '3' }],
    [undefined, 200, { 'Content-Type': 'text/html' }],
  ]) {
    let cancelled = false;
    const stream = new ReadableStream({ cancel() { cancelled = true; } });
    const { transport } = simulated(() => new Response(stream, {
      status, headers: { 'Content-Type': 'application/x-ndjson', ...headers },
    }));
    await assert.rejects(transport.download({ ...DOWNLOAD, range }), ProtocolError);
    assert.equal(cancelled, true);
  }
});

test('reports the safe recovery size on an unsatisfiable range', async () => {
  const { transport, calls } = simulated(() => failure(416, 'RANGE_NOT_SATISFIABLE', {
    'Content-Range': 'bytes */10',
  }));
  await assert.rejects(transport.download({ ...DOWNLOAD, range: 'bytes=42-' }), {
    name: 'APIError', status: 416, code: 'RANGE_NOT_SATISFIABLE', contentRange: 'bytes */10',
  });
  assert.equal(calls.length, 1);
});

test('detects an incomplete streamed range and redacts stream failures', async () => {
  const contentType = 'application/x-ndjson';
  const truncated = simulated(() => new Response('abc', {
    status: 206, headers: { 'Content-Type': contentType, 'Content-Range': 'bytes 4-7/10' },
  }));
  const file = await truncated.transport.download({ ...DOWNLOAD, range: 'bytes=4-7' });
  await assert.rejects(new Response(file.body).text(), ProtocolError);

  const broken = simulated(() => new Response(new ReadableStream({ pull() { throw new Error(KEY); } }), {
    headers: { 'Content-Type': contentType },
  }));
  const unreadable = await broken.transport.download(DOWNLOAD);
  await assert.rejects(new Response(unreadable.body).text(), error => error instanceof TransportError && !inspect(error).includes(KEY));
});

test('caller cancellation remains active on the returned download stream', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const { transport } = simulated(() => new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
    headers: { 'Content-Type': 'application/x-ndjson' },
  }));
  const file = await transport.download({ ...DOWNLOAD, signal: controller.signal });
  const reading = new Response(file.body).text();
  controller.abort(new Error(KEY));
  await assert.rejects(reading, error => error instanceof RequestAbortedError && !inspect(error).includes(KEY));
  assert.equal(cancelled, true);
});
