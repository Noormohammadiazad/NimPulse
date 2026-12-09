import test from "node:test";
import assert from "node:assert/strict";
import { AdaptiveRateController } from "../src/adaptive.js";

const config = {
  initialConcurrency: 4,
  maxConcurrency: 4,
  windowMs: 60000,
  probeAfterStableMs: 120000,
  revalidateAfterMs: 600000,
  minSuccessesBeforeProbe: 5,
};

test("drops the artificial RPM cap when even one request per minute is rate-limited", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  for (let index = 0; index < 2; index += 1) controller.noteAttempt(now + index);
  controller.noteRateLimit(now + 2);
  controller.noteRateLimit(now + 3);
  assert.equal(controller.state.target, 1);

  controller.noteAttempt(now + 60000);
  controller.noteRateLimit(now + 60001);
  const result = controller.snapshot(now + 60001);
  assert.equal(result.rate.source, "backoff-only");
  assert.equal(result.rate.boundary, "backoff-only");
  assert.equal(result.rate.target, null);
  assert.equal(result.minimumIntervalMs, 0);
  assert.equal(result.concurrency, 2);
});

test("leaves backoff-only after sustained demand and success, without aggressive parallelism", () => {
  const now = 1_800_000_000_000;
  const controller = new AdaptiveRateController(config);
  controller.concurrency = 1;
  controller.noteAttempt(now);
  controller.noteRateLimit(now + 1);
  assert.equal(controller.state.source, "backoff-only");

  const stableTime = now + config.revalidateAfterMs + 1;
  for (let index = 0; index < config.minSuccessesBeforeProbe; index += 1) {
    controller.noteSuccess(true, stableTime + index);
  }
  const result = controller.snapshot(stableTime + 10);
  assert.equal(result.rate.source, "unmeasured");
  assert.equal(result.rate.target, null);
  assert.equal(result.concurrency, 2);
});
