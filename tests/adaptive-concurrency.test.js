import test from "node:test";
import assert from "node:assert/strict";
import { AdaptiveRateController } from "../src/adaptive.js";

const config = {
  initialConcurrency: 4,
  maxConcurrency: 4,
  windowMs: 1000,
  probeAfterStableMs: 120000,
  revalidateAfterMs: 600000,
  minSuccessesBeforeProbe: 5,
};

test("reserves future upstream slots atomically instead of allowing a burst", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  controller.state.target = 2;
  const first = controller.reserveAttempt(now);
  const second = controller.reserveAttempt(now);
  assert.equal(first.delayMs, 0);
  assert.equal(second.delayMs, 500);
  assert.equal(second.reservedAt - first.reservedAt, 500);
});

test("spaces concurrent reservations after an existing attempt", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  controller.state.target = 2;
  controller.noteAttempt(now);
  const first = controller.reserveAttempt(now);
  const second = controller.reserveAttempt(now);
  assert.equal(first.delayMs, 500);
  assert.equal(second.delayMs, 1000);
});

test("shares Retry-After across independent requests", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  controller.noteRateLimit(new Headers({ "retry-after": "2" }), now);
  const result = controller.reserveAttempt(now + 100);
  assert.ok(result.delayMs >= 1800 && result.delayMs <= 1900);
  assert.ok(controller.notBefore >= now + 2000);
});

test("preserves quota metadata and uses the minimum remaining value within a reset window", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  const reset = now + 60000;
  controller.observeHeaders(new Headers({
    "RateLimit-Limit": "40;w=60",
    "RateLimit-Remaining": "5",
    "RateLimit-Reset": String(Math.floor(reset / 1000)),
  }), now, now);
  controller.observeHeaders(new Headers({ "RateLimit-Remaining": "2" }), now + 1000, now + 1000);
  controller.observeHeaders(new Headers({ "RateLimit-Remaining": "9" }), now + 2000, now + 1000);
  assert.equal(controller.quota.limit, 40);
  assert.equal(controller.quota.remaining, 2);
  assert.equal(controller.quota.resetAt, reset);
  assert.equal(controller.quota.windowMs, 60000);
});

test("does not wait for quota reset while provider quota remains", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  controller.observeHeaders(new Headers({
    "RateLimit-Limit": "40;w=60",
    "RateLimit-Remaining": "39",
    "RateLimit-Reset": String(Math.floor((now + 60000) / 1000)),
  }), now);

  assert.equal(controller.reserveAttempt(now + 1).delayMs, 0);
});

test("starts a new quota window after the prior reset expires", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  controller.observeHeaders(new Headers({
    "RateLimit-Limit": "40;w=60",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(Math.floor((now + 1000) / 1000)),
  }), now);

  controller.snapshot(now + 1001);
  controller.observeHeaders(new Headers({
    "RateLimit-Remaining": "10",
    "RateLimit-Reset": String(Math.floor((now + 61000) / 1000)),
  }), now + 1001);

  assert.equal(controller.quota.remaining, 10);
  assert.equal(controller.reserveAttempt(now + 1002).delayMs, 0);
});

test("discards a legacy reset header throttle when restored quota remains", () => {
  const now = 1_800_000_000_000;
  const resetAt = now + 60000;
  const controller = new AdaptiveRateController(config, {
    state: { algorithmVersion: 3 },
    quota: { limit: 40, remaining: 39, resetAt, windowMs: 60000, observedAt: now },
    notBefore: resetAt,
  });

  assert.equal(controller.reserveAttempt(now + 1).delayMs, 0);
});

test("counts only active timestamps and amortizes expired timestamp compaction", () => {
  const controller = new AdaptiveRateController(config);
  for (let index = 0; index < 200; index += 1) {
    controller.noteAttempt(10_000 + index);
    controller.noteSuccess(false, 10_000 + index);
  }

  const active = controller.snapshot(11_150);
  assert.equal(active.attemptsLastWindow, 49);
  assert.equal(active.successesLastWindow, 49);
  assert.ok(controller.attempts.length < 200);
  assert.ok(controller.successes.length < 200);

  const expired = controller.snapshot(11_200);
  assert.equal(expired.attemptsLastWindow, 0);
  assert.equal(expired.successesLastWindow, 0);
});

test("rate-limit observations ignore attempts outside the active window", () => {
  const controller = new AdaptiveRateController(config);
  controller.noteAttempt(10_000);
  controller.noteAttempt(11_100);
  controller.noteAttempt(11_101);
  controller.noteRateLimit(11_102);

  assert.equal(controller.state.upperBound, 2);
  assert.equal(controller.state.source, "observed-429");
});

test("falls back safely from malformed compatible state", () => {
  const controller = new AdaptiveRateController(config, {
    state: { algorithmVersion: 3, target: "invalid", windowMs: "invalid" },
    concurrency: undefined,
    quota: { remaining: "invalid", resetAt: "invalid" },
  });
  assert.equal(controller.concurrency, config.initialConcurrency);
  assert.equal(controller.state.target, null);
  assert.equal(controller.state.windowMs, config.windowMs);
  assert.equal(controller.quota.remaining, null);
  assert.equal(controller.quota.resetAt, null);
  assert.equal(controller.nextDelay(), 0);
});
