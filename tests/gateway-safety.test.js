import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { AdaptiveRateController } from "../src/adaptive.js";
import { createGatewayServer } from "../src/gateway.js";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  server.close();
  server.closeAllConnections?.();
  await once(server, "close");
}

function configuration(upstreamPort, overrides = {}) {
  return {
    listen: { host: "127.0.0.1", port: 0 },
    upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/v1`,
    localBasePath: "/v1",
    maxRequestBodyBytes: 16,
    maxErrorBodyBytes: 1024,
    maxQueue: 4,
    maxAttempts: 3,
    maxElapsedMs: 5000,
    upstreamHeaderTimeoutMs: 1000,
    retry: {
      rateBackoffMs: 1,
      queueBackoffMs: 1,
      overloadBackoffMs: 1,
      transientBackoffMs: 1,
      maxBackoffMs: 5,
      serverHintJitterMs: 0,
    },
    adaptive: {
      initialConcurrency: 2,
      maxConcurrency: 2,
      windowMs: 1000,
      probeAfterStableMs: 120000,
      revalidateAfterMs: 600000,
      minSuccessesBeforeProbe: 5,
      maxRecentEvents: 50,
    },
    ...overrides,
  };
}

function harness(handler, overrides = {}) {
  const events = [];
  const upstream = http.createServer(handler);
  const store = {
    record: async (type, details = {}) => events.push({ type, ...details }),
    flush: async () => {},
    snapshot: (controller, extra = {}) => ({ ...extra, adaptive: controller.snapshot(), events }),
  };
  return { upstream, store, events, config: (port) => configuration(port, overrides) };
}

async function start(t, handler, overrides = {}) {
  const context = harness(handler, overrides);
  const upstreamPort = await listen(context.upstream);
  const config = context.config(upstreamPort);
  const controller = new AdaptiveRateController(config.adaptive);
  const gateway = createGatewayServer({ config, controller, store: context.store });
  const gatewayPort = await listen(gateway);
  t.after(() => Promise.all([close(gateway), close(context.upstream)]));
  return { ...context, controller, gateway, gatewayPort, config };
}

test("serializes upstream start times when concurrent requests share a rate target", async (t) => {
  const starts = [];
  const { gatewayPort, controller } = await start(t, (request, response) => {
    starts.push(Date.now());
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  controller.state.target = 1;
  const response = await Promise.all([
    fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, { method: "POST", body: "{}" }),
    fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, { method: "POST", body: "{}" }),
  ]);
  assert.deepEqual(response.map((item) => item.status), [200, 200]);
  starts.sort((a, b) => a - b);
  assert.ok(starts[1] - starts[0] >= 900);
});

test("shares a final-attempt Retry-After with the next independent request", async (t) => {
  const starts = [];
  let count = 0;
  const { gatewayPort } = await start(t, (request, response) => {
    starts.push(Date.now());
    count += 1;
    if (count === 1) {
      response.writeHead(429, { "retry-after": "1", "content-type": "application/json" });
      response.end('{"error":"rate limit"}');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  }, { maxAttempts: 1 });

  const first = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(first.status, 429);
  const second = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(second.status, 200);
  assert.ok(starts[1] - starts[0] >= 900);
});

test("never replays after a completed stream even if completed bookkeeping rejects", async (t) => {
  let attempts = 0;
  const context = await start(t, (request, response) => {
    attempts += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: [DONE]\n\n");
  });
  context.store.record = async (type, details = {}) => {
    if (type === "completed") throw new Error("bookkeeping failed");
    context.events.push({ type, ...details });
  };
  const response = await fetch(`http://127.0.0.1:${context.gatewayPort}/v1/chat/completions`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "data: [DONE]\n\n");
  assert.equal(attempts, 1);
});

test("bounds a stalled error body with the total deadline", async (t) => {
  const started = Date.now();
  const { gatewayPort } = await start(t, (request, response) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.write('{"partial":');
  }, { maxElapsedMs: 600, upstreamHeaderTimeoutMs: 5000 });
  const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(response.status, 504);
  assert.ok(Date.now() - started < 3000);
});

test("rejects declared oversized bodies before any upstream attempt", async (t) => {
  let attempts = 0;
  const { gatewayPort } = await start(t, (request, response) => {
    attempts += 1;
    response.writeHead(200);
    response.end("{}");
  });
  const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "this body is much larger than sixteen bytes",
  });
  assert.equal(response.status, 413);
  assert.equal(attempts, 0);
});

test("rejects oversized chunked bodies instead of waiting for iterator cleanup", async (t) => {
  const { gatewayPort } = await start(t, (request, response) => {
    response.writeHead(200);
    response.end("unexpected upstream request");
  });
  const status = await new Promise((resolve, reject) => {
    const request = http.request(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
    }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.setTimeout(1500, () => request.destroy(new Error("Timed out waiting for the body-size response")));
    request.once("error", reject);
    request.write("1234567890");
    request.end("abcdefghij");
  });
  assert.equal(status, 413);
});

test("strips connection-nominated and hop-by-hop headers in both directions", async (t) => {
  let seen = null;
  const { gatewayPort } = await start(t, (request, response) => {
    seen = request.headers;
    response.writeHead(200, {
      "content-type": "application/json",
      connection: "x-upstream-private",
      "x-upstream-private": "secret",
      "proxy-connection": "keep-alive",
      te: "trailers",
      via: "1.0 upstream",
    });
    response.end("{}");
  });
  const response = await new Promise((resolve, reject) => {
    const request = http.request(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        connection: "x-client-private",
        "x-client-private": "secret",
        te: "trailers",
        trailer: "x-trailer",
        "x-trailer": "value",
        "transfer-encoding": "chunked",
      },
    }, (result) => {
      result.resume();
      result.once("end", () => resolve(result));
      result.once("error", reject);
    });
    request.once("error", reject);
    request.end("{}");
  });
  assert.equal(response.statusCode, 200);
  assert.equal(seen["x-client-private"], undefined);
  assert.equal(seen.te, undefined);
  assert.equal(seen.trailer, undefined);
  assert.equal(seen.via, "1.1 nimpulse");
  assert.equal(response.headers["x-upstream-private"], undefined);
  assert.equal(response.headers["proxy-connection"], undefined);
  assert.equal(response.headers.te, undefined);
  assert.equal(response.headers.via, "1.0 upstream, 1.1 nimpulse");
});

test("status exposes only the upstream host, not URL credentials or query values", async (t) => {
  const context = await start(t, (_request, response) => {
    response.writeHead(200);
    response.end("{}");
  }, { upstreamBaseURL: "https://user:secret@upstream.example/v1?token=private" });
  const response = await fetch(`http://127.0.0.1:${context.gatewayPort}/__gateway/status`);
  const body = await response.json();

  assert.equal(body.upstreamHost, "upstream.example");
  assert.equal(body.upstreamBaseURL, undefined);
  assert.doesNotMatch(JSON.stringify(body), /secret|private/);
});
