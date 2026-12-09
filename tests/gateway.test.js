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

function configuration(upstreamPort) {
  return {
    listen: { host: "127.0.0.1", port: 0 },
    upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/v1`,
    localBasePath: "/v1",
    maxRequestBodyBytes: 1024 * 1024,
    maxErrorBodyBytes: 16 * 1024,
    maxQueue: 2,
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
      windowMs: 60000,
      probeAfterStableMs: 120000,
      revalidateAfterMs: 600000,
      minSuccessesBeforeProbe: 5,
      maxRecentEvents: 20,
    },
  };
}

function harness(upstreamHandler) {
  const events = [];
  const upstream = http.createServer(upstreamHandler);
  const store = {
    record: async (type, details = {}) => events.push({ type, ...details }),
    flush: async () => {},
    snapshot: (controller) => ({ adaptive: controller.snapshot(), events }),
  };
  return { upstream, store, events };
}

test("retries a pre-stream 429, preserves authorization, and streams the success", async (t) => {
  let attempts = 0;
  let authorization = null;
  const { upstream, store, events } = harness(async (request, response) => {
    attempts += 1;
    authorization = request.headers.authorization;
    if (attempts === 1) {
      response.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
        "ratelimit-limit": "40;w=60",
        "ratelimit-remaining": "0",
        "ratelimit-reset": "0",
      });
      response.end(JSON.stringify({ error: { message: "Too Many Requests" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
    setImmediate(() => response.end("data: [DONE]\n\n"));
  });

  const upstreamPort = await listen(upstream);
  const controller = new AdaptiveRateController(configuration(upstreamPort).adaptive);
  const gateway = createGatewayServer({ config: configuration(upstreamPort), controller, store });
  const gatewayPort = await listen(gateway);
  t.after(() => Promise.all([close(gateway), close(upstream)]));

  const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-secret-not-a-real-key",
    },
    body: JSON.stringify({ model: "test", stream: true }),
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /OK/);
  assert.match(body, /\[DONE\]/);
  assert.equal(response.headers.get("x-adaptive-gateway-attempts"), "2");
  assert.equal(attempts, 2);
  assert.equal(authorization, "Bearer test-secret-not-a-real-key");
  assert.equal(controller.state.source, "provider-headers");
  assert.equal(controller.state.target, 40);
  assert.ok(events.some((event) => event.type === "retry_scheduled" && event.reason === "retry-after"));
  const completed = events.find((event) => event.type === "completed");
  assert.equal(typeof completed.upstreamTtfbMs, "number");
  assert.equal(typeof completed.streamMs, "number");
  assert.ok(completed.requestId);
  assert.ok(events.filter((event) => event.type === "upstream_attempt").every((event) =>
    typeof event.rateWaitMs === "number" && event.requestId === completed.requestId));
  assert.ok(!JSON.stringify(events).includes("test-secret-not-a-real-key"));
});

test("returns a non-retryable upstream error without another request", async (t) => {
  let attempts = 0;
  const { upstream, store } = harness((request, response) => {
    attempts += 1;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Invalid request" } }));
  });

  const upstreamPort = await listen(upstream);
  const controller = new AdaptiveRateController(configuration(upstreamPort).adaptive);
  const gateway = createGatewayServer({ config: configuration(upstreamPort), controller, store });
  const gatewayPort = await listen(gateway);
  t.after(() => Promise.all([close(gateway), close(upstream)]));

  const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-adaptive-gateway-classification"), "not_retryable");
  assert.equal(attempts, 1);
});

test("never replays a request after a successful response has started streaming", async (t) => {
  let attempts = 0;
  const { upstream, store, events } = harness((request, response) => {
    attempts += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"partial":true}\n\n');
    setTimeout(() => response.destroy(), 5);
  });

  const upstreamPort = await listen(upstream);
  const controller = new AdaptiveRateController(configuration(upstreamPort).adaptive);
  const gateway = createGatewayServer({ config: configuration(upstreamPort), controller, store });
  const gatewayPort = await listen(gateway);
  t.after(() => Promise.all([close(gateway), close(upstream)]));

  try {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await response.text();
  } catch {
    // An interrupted stream is expected; the important assertion is no replay.
  }

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(attempts, 1);
  assert.ok(events.some((event) => event.type === "failed" && event.reason === "stream_interrupted"));
});
