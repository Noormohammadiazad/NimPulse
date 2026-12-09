import http from "node:http";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ConcurrencyGate } from "./adaptive.js";
import {
  classifyError,
  isRetryableClassification,
  retryDelay,
  sleep,
} from "./policy.js";

const REQUEST_HEADER_DENYLIST = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
  "te",
  "trailer",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "origin",
  "referer",
]);

const RESPONSE_HEADER_DENYLIST = new Set([
  "connection",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "proxy-connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

function json(response, status, payload, extraHeaders = {}, onFinish) {
  if (response.writableEnded || response.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(body, onFinish);
}

function upstreamUrl(config, incoming) {
  const base = new URL(config.upstreamBaseURL);
  const suffix = incoming.pathname.slice(config.localBasePath.length);
  base.pathname = `${base.pathname.replace(/\/$/, "")}${suffix}`;
  base.search = incoming.search;
  return base;
}

function connectionTokens(headers) {
  const value = headers?.connection ?? headers?.get?.("connection");
  return String(value ?? "").split(",").map((token) => token.trim().toLowerCase()).filter(Boolean);
}

function appendVia(value) {
  const previous = String(value ?? "").trim();
  return previous ? `${previous}, 1.1 nimpulse` : "1.1 nimpulse";
}

function requestHeaders(request) {
  const headers = {};
  const tokens = new Set(connectionTokens(request.headers));
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (REQUEST_HEADER_DENYLIST.has(lower) || tokens.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  headers["accept-encoding"] = "identity";
  headers.via = appendVia(headers.via);
  return headers;
}

function responseHeaders(headers) {
  const result = {};
  const tokens = new Set(connectionTokens(headers));
  headers.forEach((value, name) => {
    if (!RESPONSE_HEADER_DENYLIST.has(name.toLowerCase()) && !tokens.has(name.toLowerCase())) {
      result[name] = value;
    }
  });
  if (typeof headers.getSetCookie === "function") {
    const cookies = headers.getSetCookie();
    if (cookies.length > 0) result["set-cookie"] = cookies;
  }
  result.via = appendVia(result.via);
  return result;
}

async function readRequestBody(request, maximum, signal) {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maximum) {
    const error = new Error("Request body exceeds the configured local limit");
    error.code = "BODY_TOO_LARGE";
    throw error;
  }

  const chunks = [];
  let total = 0;
  const iterator = request[Symbol.asyncIterator]();
  try {
    while (true) {
      const { done, value } = await abortable(iterator.next(), signal);
      if (done) break;
      total += value.length;
      if (total > maximum) {
        const error = new Error("Request body exceeds the configured local limit");
        error.code = "BODY_TOO_LARGE";
        error.closeConnection = true;
        request.resume();
        throw error;
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error.code !== "BODY_TOO_LARGE" && typeof iterator.return === "function") {
      await iterator.return().catch(() => {});
    }
    throw error;
  }
  return Buffer.concat(chunks);
}

async function readErrorBody(response, maximum, signal) {
  if (!response.body) return { body: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await abortable(reader.read(), signal);
    if (done) break;
    const remaining = maximum - total;
    if (value.length > remaining) {
      chunks.push(Buffer.from(value.slice(0, Math.max(0, remaining))));
      total = maximum;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(Buffer.from(value));
    total += value.length;
  }
  return { body: Buffer.concat(chunks, total), truncated };
}

async function fetchUpstream(url, request, body, config, requestSignal, deadline) {
  if (requestSignal.aborted) throw requestSignal.reason;
  const controller = new AbortController();
  const onAbort = () => controller.abort(requestSignal.reason);
  requestSignal.addEventListener("abort", onAbort, { once: true });
  const timeoutMs = Math.min(config.upstreamHeaderTimeoutMs, Math.max(0, deadline - Date.now()));
  if (timeoutMs <= 0) {
    const error = new Error("The upstream retry budget is exhausted");
    error.code = "DEADLINE_EXCEEDED";
    throw error;
  }
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Upstream response headers timed out", "TimeoutError"));
  }, timeoutMs);

  const cleanup = () => requestSignal.removeEventListener("abort", onAbort);
  try {
    const response = await fetch(url, {
      method: request.method,
      headers: requestHeaders(request),
      body,
      signal: controller.signal,
      redirect: "manual",
    });
    clearTimeout(timeout);
    return { response, cleanup };
  } catch (error) {
    clearTimeout(timeout);
    cleanup();
    throw error;
  }
}

function isGenerationRequest(request, pathname, localBasePath) {
  if (request.method !== "POST") return false;
  const suffix = pathname.slice(localBasePath.length);
  return suffix === "/chat/completions" || suffix === "/responses" || suffix === "/completions";
}

function abortReason(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

async function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let onAbort;
  const cancellation = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, cancellation]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function deadlineSignal(signal, deadline) {
  const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  return { signal: AbortSignal.any([signal, timeout]), timeout };
}

export function createGatewayServer({ config, controller, store }) {
  const gate = new ConcurrencyGate(controller, config.maxQueue);
  const startedAt = Date.now();

  async function waitForRate(signal, deadline) {
    if (signal.aborted) throw signal.reason;
    const { delayMs } = controller.reserveAttempt();
    if (delayMs <= 0) return;
    if (Date.now() + delayMs >= deadline) {
      const error = new Error("The measured rate window exceeds this request's retry budget");
      error.code = "DEADLINE_EXCEEDED";
      throw error;
    }
    await sleep(delayMs, signal);
  }

  async function proxy(request, response, incoming, body, signal, generation, startedRequest, requestId) {
    const maximumAttempts = generation ? config.maxAttempts : 1;
    const deadline = startedRequest + config.maxElapsedMs;
    const target = upstreamUrl(config, incoming);
    const logPath = incoming.pathname;

    for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
      if (Date.now() >= deadline) {
        await store.record("failed", { requestId, reason: "deadline_exceeded", path: logPath });
        json(response, 504, {
          error: { type: "gateway_deadline_exceeded", message: "The local retry budget was exhausted." },
        });
        return;
      }

      let upstreamStartedAt = null;
      let upstreamTtfbMs = null;
      let committed = false;
      try {
        const rateWaitStartedAt = Date.now();
        if (generation) {
          await waitForRate(signal, deadline);
          controller.noteAttempt();
        }
        const rateWaitMs = Date.now() - rateWaitStartedAt;
        upstreamStartedAt = Date.now();
        await store.record("upstream_attempt", {
          requestId,
          path: logPath,
          attempt,
          generation,
          rateWaitMs,
          totalWaitMs: upstreamStartedAt - startedRequest,
        });
        const upstream = await fetchUpstream(target, request, body, config, signal, deadline);
        const upstreamResponse = upstream.response;
        upstreamTtfbMs = Date.now() - upstreamStartedAt;

        if (generation) controller.observeHeaders(upstreamResponse.headers, Date.now(), upstreamStartedAt);

        if (upstreamResponse.status >= 200 && upstreamResponse.status < 300) {
          committed = true;
          const headers = {
            ...responseHeaders(upstreamResponse.headers),
            "x-adaptive-gateway-attempts": String(attempt),
            "x-adaptive-gateway-rate-source": controller.state.source,
          };
          response.writeHead(upstreamResponse.status, headers);
          const streamStartedAt = Date.now();
          try {
            if (request.method === "HEAD" || !upstreamResponse.body) {
              response.end();
            } else {
              await pipeline(Readable.fromWeb(upstreamResponse.body), response, { signal });
            }
          } catch (error) {
            // A partial success must never be replayed: the client may already
            // have received tokens or tool-call fragments.
            await store.record("failed", {
              requestId, path: logPath,
              attempt,
              reason: "stream_interrupted",
              errorName: error?.name ?? "Error",
            });
            response.destroy(error);
            return;
          } finally {
            upstream.cleanup();
          }
          if (generation) controller.noteSuccess(gate.waiting > 0);
          await store.record("completed", {
            requestId, path: logPath,
            attempt,
            status: upstreamResponse.status,
            upstreamTtfbMs,
            streamMs: Date.now() - streamStartedAt,
            durationMs: Date.now() - startedRequest,
          });
          return;
        }

        let errorPayload;
        try {
          errorPayload = await readErrorBody(upstreamResponse, config.maxErrorBodyBytes, signal);
        } finally {
          upstream.cleanup();
        }
        const errorText = errorPayload.body.toString("utf8");
        const classification = classifyError(upstreamResponse.status, errorText);
        if (classification !== "not_retryable") {
          await store.record(classification, {
            requestId,
            path: logPath,
            attempt,
            status: upstreamResponse.status,
            upstreamTtfbMs,
          });
        }

        if (generation && classification === "rate_limit") {
          controller.noteRateLimit(upstreamResponse.headers);
        }
        const canRetry = generation &&
          isRetryableClassification(classification) &&
          attempt < maximumAttempts &&
          Date.now() < deadline;

        if (canRetry) {
          const retry = retryDelay({
            classification,
            attempt,
            headers: upstreamResponse.headers,
            body: errorText,
            config: config.retry,
          });
          if (Date.now() + retry.delayMs < deadline) {
            await store.record("retry_scheduled", {
              requestId, path: logPath,
              attempt,
              status: upstreamResponse.status,
              classification,
              delayMs: retry.delayMs,
              reason: retry.reason,
            });
            await sleep(retry.delayMs, signal);
            continue;
          }
        }

        await store.record("failed", {
          requestId, path: logPath,
          attempt,
          status: upstreamResponse.status,
          classification,
          errorBodyTruncated: errorPayload.truncated,
        });
        response.writeHead(upstreamResponse.status, {
          ...responseHeaders(upstreamResponse.headers),
          "content-length": errorPayload.body.length,
          "x-adaptive-gateway-attempts": String(attempt),
          "x-adaptive-gateway-classification": classification,
        });
        response.end(errorPayload.body);
        return;
      } catch (error) {
        if (error.code === "DEADLINE_EXCEEDED" || signal.reason?.name === "TimeoutError") {
          await store.record("failed", { requestId, path: logPath, reason: error.code ?? "deadline_exceeded" });
          json(response, 504, {
            error: { type: "deadline_exceeded", message: "The local retry budget was exhausted." },
          });
          return;
        }
        if (signal.aborted || abortReason(error)) return;
        if (typeof committed !== "undefined" && committed) {
          // The response is already committed. Never turn a local bookkeeping
          // failure into another model generation attempt.
          if (!response.writableEnded && !response.destroyed) response.destroy(error);
          return;
        }
        if (error.code === "DEADLINE_EXCEEDED") {
          await store.record("failed", { requestId, path: logPath, reason: error.code });
          json(response, 504, {
            error: { type: "gateway_deadline_exceeded", message: error.message },
          });
          return;
        }

        const classification = error?.name === "TimeoutError" ? "upstream_timeout" : "network";
        await store.record("transport_error", {
          requestId, path: logPath,
          attempt,
          classification,
          upstreamTtfbMs: upstreamStartedAt === null ? null : Date.now() - upstreamStartedAt,
          errorName: error?.name ?? "Error",
          errorCode: error?.code ?? null,
        });

        const canRetry = generation && attempt < maximumAttempts && Date.now() < deadline;
        if (canRetry) {
          const retry = retryDelay({
            classification,
            attempt,
            headers: null,
            config: config.retry,
          });
          if (Date.now() + retry.delayMs < deadline) {
            await store.record("retry_scheduled", {
              requestId, path: logPath,
              attempt,
              classification,
              delayMs: retry.delayMs,
              reason: retry.reason,
            });
            await sleep(retry.delayMs, signal);
            continue;
          }
        }

        await store.record("failed", { requestId, path: logPath, attempt, classification });
        json(response, classification === "upstream_timeout" ? 504 : 502, {
          error: {
            type: classification,
            message: classification === "upstream_timeout"
              ? "The upstream provider did not return response headers in time."
              : "The upstream provider could not be reached.",
          },
        });
        return;
      }
    }
  }

  const server = http.createServer(async (request, response) => {
    const startedRequest = Date.now();
    const incoming = new URL(request.url, "http://127.0.0.1");
    const abortController = new AbortController();
    const signal = abortController.signal;
    let lifecycle;
    const abort = () => abortController.abort(new DOMException("Client disconnected", "AbortError"));
    request.once("aborted", abort);
    response.once("close", () => {
      if (!response.writableEnded) abort();
    });

    try {
      if (request.method === "GET" && incoming.pathname === "/__gateway/health") {
        json(response, 200, {
          ok: true,
          uptimeMs: Date.now() - startedAt,
          active: gate.active,
          queued: gate.waiting,
          adaptive: controller.snapshot(),
        });
        return;
      }
      if (request.method === "GET" && incoming.pathname === "/__gateway/status") {
        json(response, 200, store.snapshot(controller, {
          ok: true,
          uptimeMs: Date.now() - startedAt,
          active: gate.active,
          queued: gate.waiting,
          upstreamHost: new URL(config.upstreamBaseURL).host,
        }));
        return;
      }
      if (
        incoming.pathname !== config.localBasePath &&
        !incoming.pathname.startsWith(`${config.localBasePath}/`)
      ) {
        json(response, 404, { error: { type: "not_found", message: "Unknown local gateway path." } });
        return;
      }

      const generation = isGenerationRequest(request, incoming.pathname, config.localBasePath);
      const requestId = randomUUID();
      await store.record("incoming", { requestId, path: incoming.pathname, method: request.method, generation });
      const deadline = startedRequest + config.maxElapsedMs;
      lifecycle = deadlineSignal(signal, deadline);

      const declaredLength = Number(request.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > config.maxRequestBodyBytes) {
        const error = new Error("Request body exceeds the configured local limit");
        error.code = "BODY_TOO_LARGE";
        throw error;
      }

      const release = await gate.acquire(lifecycle.signal);
      try {
        const body = await readRequestBody(request, config.maxRequestBodyBytes, lifecycle.signal);
        await proxy(request, response, incoming, body, lifecycle.signal, generation, startedRequest, requestId);
      } finally {
        release();
        if (generation) await store.flush(controller);
      }
    } catch (error) {
      if (lifecycle?.timeout.aborted) {
        json(response, 504, {
          error: { type: "deadline_exceeded", message: "The local retry budget was exhausted." },
        });
        return;
      }
      if (signal.aborted || abortReason(error)) return;
      if (error.code === "BODY_TOO_LARGE") {
        if (error.closeConnection) {
          request.shouldKeepAlive = false;
          json(response, 413, { error: { type: "body_too_large", message: error.message } }, { connection: "close" }, () => request.destroy());
        } else {
          json(response, 413, { error: { type: "body_too_large", message: error.message } });
        }
        return;
      }
      if (error.code === "QUEUE_FULL") {
        json(response, 429, {
          error: { type: "local_queue_full", message: "The local gateway queue is full; retry later." },
        }, { "retry-after": "5" });
        return;
      }
      await store.record("failed", { reason: "local_gateway_error", errorName: error?.name ?? "Error" });
      json(response, 500, {
        error: { type: "local_gateway_error", message: "The local gateway could not process the request." },
      });
    }
  });

  server.requestTimeout = 0;
  server.timeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 5000;
  return server;
}
