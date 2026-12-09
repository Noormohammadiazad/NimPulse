import test from "node:test";
import assert from "node:assert/strict";
import { AdaptiveRateController } from "../src/adaptive.js";
import {
  classifyError,
  parseRateHeaders,
  parseRetryAfter,
  retryDelay,
} from "../src/policy.js";

const retryConfig = {
  rateBackoffMs: 5000,
  queueBackoffMs: 15000,
  overloadBackoffMs: 15000,
  transientBackoffMs: 2000,
  maxBackoffMs: 120000,
  serverHintJitterMs: 250,
};

const adaptiveConfig = {
  initialConcurrency: 4,
  maxConcurrency: 4,
  windowMs: 60000,
  probeAfterStableMs: 120000,
  revalidateAfterMs: 180000,
  minSuccessesBeforeProbe: 5,
};

test("parses provider quota headers and reset duration", () => {
  const now = 1_800_000_000_000;
  const headers = new Headers({
    "RateLimit-Limit": "40;w=60",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": "12",
  });
  const result = parseRateHeaders(headers, now);
  assert.equal(result.limit, 40);
  assert.equal(result.remaining, 0);
  assert.equal(result.windowMs, 60000);
  assert.equal(result.resetAt, now + 12000);
});

test("parses Retry-After as seconds and HTTP date", () => {
  const now = Date.parse("Wed, 06 Dec 2026 12:00:00 GMT");
  assert.equal(parseRetryAfter("7", now), 7000);
  assert.equal(parseRetryAfter("Wed, 06 Dec 2026 12:00:09 GMT", now), 9000);
});

test("separates account rate limits from provider capacity failures", () => {
  assert.equal(classifyError(429, "Too Many Requests"), "rate_limit");
  assert.equal(classifyError(500, 'router policy class "default" queue max_wait_ms limit reached (current=15001, limit=15000)'), "queue_timeout");
  assert.equal(classifyError(429, "router queue max_wait_ms limit reached"), "queue_timeout");
  assert.equal(classifyError(503, "Service temporarily overloaded"), "overloaded");
  assert.equal(classifyError(429, "Service temporarily overloaded"), "overloaded");
  assert.equal(classifyError(400, "Invalid request"), "not_retryable");
});

test("uses server timing hints before local backoff", () => {
  const now = Date.now();
  const retryAfter = retryDelay({
    classification: "rate_limit",
    attempt: 1,
    headers: new Headers({ "Retry-After": "7" }),
    now,
    config: retryConfig,
    random: () => 0,
  });
  assert.deepEqual(retryAfter, { delayMs: 7000, reason: "retry-after" });

  const queue = retryDelay({
    classification: "queue_timeout",
    attempt: 1,
    headers: new Headers(),
    body: "queue max_wait_ms=15000, unrelated limit=5",
    now,
    config: retryConfig,
    random: () => 0,
  });
  assert.equal(queue.reason, "adaptive-backoff");
  assert.equal(queue.delayMs, 7500);
});

test("starts unthrottled and requires repeated 429 evidence for a persistent cap", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(adaptiveConfig);
  assert.equal(controller.nextDelay(now), 0);
  assert.equal(controller.snapshot(now).rate.boundary, "unmeasured");

  for (let index = 0; index < 10; index += 1) controller.noteAttempt(now + index);
  controller.noteRateLimit(now + 10);
  const first = controller.snapshot(now + 10);
  assert.equal(first.rate.source, "observed-429");
  assert.equal(first.rate.upperBound, 10);
  assert.equal(first.rate.target, null);
  assert.equal(first.minimumIntervalMs, 0);

  controller.noteRateLimit(now + 11);
  const repeated = controller.snapshot(now + 11);
  assert.equal(repeated.rate.target, 9);
  assert.ok(repeated.minimumIntervalMs > 0);
});

test("revalidates and confirms an observed boundary without artificial traffic", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(adaptiveConfig);
  for (let index = 0; index < 10; index += 1) controller.noteAttempt(now + index);
  controller.noteRateLimit(now + 10);
  controller.noteRateLimit(now + 11);

  const stableTime = now + 10 + adaptiveConfig.probeAfterStableMs + 1;
  for (let index = 0; index < 9; index += 1) controller.noteSuccess(true, stableTime + index);
  const initial = controller.snapshot(stableTime + 10);
  assert.equal(initial.rate.target, 9);
  assert.equal(initial.rate.boundary, "observed-boundary");

  const revalidationTime = now + adaptiveConfig.revalidateAfterMs + adaptiveConfig.probeAfterStableMs + 30;
  for (let index = 0; index < 9; index += 1) controller.noteSuccess(true, revalidationTime + index);
  assert.equal(controller.state.target, 10);

  for (let index = 0; index < 10; index += 1) controller.noteAttempt(revalidationTime + 20 + index);
  controller.noteRateLimit(revalidationTime + 40);
  const confirmed = controller.snapshot(revalidationTime + 40);
  assert.equal(confirmed.rate.lowerBound, 9);
  assert.equal(confirmed.rate.upperBound, 10);
  assert.equal(confirmed.rate.upperConfirmations, 3);
  assert.equal(confirmed.rate.target, 9);
  assert.equal(confirmed.rate.boundary, "observed-boundary");
});

test("a successful upper-bound revalidation allows the estimate to rise", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(adaptiveConfig);
  for (let index = 0; index < 10; index += 1) controller.noteAttempt(now + index);
  controller.noteRateLimit(now + 10);
  controller.noteRateLimit(now + 11);

  const firstStable = now + adaptiveConfig.probeAfterStableMs + 20;
  for (let index = 0; index < 9; index += 1) controller.noteSuccess(true, firstStable + index);
  const revalidation = now + adaptiveConfig.revalidateAfterMs + adaptiveConfig.probeAfterStableMs + 30;
  for (let index = 0; index < 9; index += 1) controller.noteSuccess(true, revalidation + index);
  assert.equal(controller.state.target, 10);

  const higherStable = revalidation + adaptiveConfig.probeAfterStableMs + 30;
  for (let index = 0; index < 10; index += 1) controller.noteSuccess(true, higherStable + index);
  const result = controller.snapshot(higherStable + 10);
  assert.equal(result.rate.lowerBound, 10);
  assert.equal(result.rate.upperBound, null);
  assert.equal(result.rate.boundary, "learning");
});

test("provider-reported limits take precedence over local estimates", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(adaptiveConfig);
  for (let index = 0; index < 10; index += 1) controller.noteAttempt(now + index);
  controller.noteRateLimit(now + 10);
  controller.observeHeaders(new Headers({ "RateLimit-Limit": "40;w=60" }), now + 11);
  const result = controller.snapshot(now + 11);
  assert.equal(result.rate.source, "provider-headers");
  assert.equal(result.rate.target, 40);
  assert.equal(result.rate.boundary, "provider-reported");
});

test("restores concurrency gradually after stable provider-limited traffic", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(adaptiveConfig);
  controller.observeHeaders(new Headers({ "RateLimit-Limit": "40;w=60" }), now);
  controller.noteRateLimit(now);
  controller.noteRateLimit(now + 1);
  assert.equal(controller.concurrency, 1);
  controller.observeHeaders(new Headers({ "RateLimit-Limit": "40;w=60" }), now);

  const stableTime = now + adaptiveConfig.probeAfterStableMs + 1;
  for (let index = 0; index < adaptiveConfig.minSuccessesBeforeProbe; index += 1) {
    controller.noteSuccess(true, stableTime + index);
  }
  assert.equal(controller.concurrency, 2);
  assert.equal(controller.state.target, 40);
});
