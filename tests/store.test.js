import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Store } from "../src/store.js";
import { AdaptiveRateController } from "../src/adaptive.js";

async function harness(t) {
  const root = await mkdtemp(path.join(tmpdir(), "nimpulse-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    stateFile: "runtime/state.json",
    eventLogFile: "runtime/events.jsonl",
    maxEventLogBytes: 128,
    adaptive: {
      initialConcurrency: 2,
      maxConcurrency: 2,
      windowMs: 60000,
      maxRecentEvents: 2,
      probeAfterStableMs: 120000,
      revalidateAfterMs: 600000,
      minSuccessesBeforeProbe: 5,
    },
  };
  const store = await Store.open(root, config);
  const controller = new AdaptiveRateController(config.adaptive);
  return { root, config, store, controller };
}

test("sanitizes malformed saved state and flushes a consistent snapshot", async (t) => {
  const { root, store, controller } = await harness(t);
  store.state.recentEvents = [{ type: "one" }, { type: "two" }, { type: "three" }];
  await store.record("incoming", { value: 1 });
  await store.flush(controller);
  const saved = JSON.parse(await readFile(path.join(root, "runtime/state.json"), "utf8"));
  assert.equal(saved.state.recentEvents.length, 2);
  assert.equal(saved.state.stats.incoming, 1);
  assert.ok(saved.updatedAt);
  assert.ok(saved.controller.lastReservedAttemptAt !== undefined);
});

test("bounds diagnostic backlog and writes batched events", async (t) => {
  const { root, store, controller } = await harness(t);
  for (let index = 0; index < 500; index += 1) store.record("incoming", { index });
  assert.ok(store.pendingEvents.length <= 100);
  assert.ok(store.state.stats.droppedLogEvents > 0);
  await store.flush(controller);
  const log = await readFile(path.join(root, "runtime/events.jsonl"), "utf8");
  assert.ok(log.includes("incoming"));
});

test("keeps recent events bounded and in chronological order", async (t) => {
  const { root, store, controller } = await harness(t);
  for (let index = 0; index < 9; index += 1) store.record("incoming", { index });

  assert.deepEqual(store.state.recentEvents.map((event) => event.index), [7, 8]);
  assert.deepEqual(store.snapshot(controller).recentEvents.map((event) => event.index), [7, 8]);
  await store.flush(controller);
  const saved = JSON.parse(await readFile(path.join(root, "runtime/state.json"), "utf8"));
  assert.deepEqual(saved.state.recentEvents.map((event) => event.index), [7, 8]);
});

test("ignores invalid recentEvents and stats types when opening state", async (t) => {
  const { root, store } = await harness(t);
  await writeFile(path.join(root, "runtime/state.json"), JSON.stringify({
    state: { recentEvents: { invalid: true }, stats: [] },
    controller: [],
  }));
  const reopened = await Store.open(root, {
    stateFile: "runtime/state.json",
    eventLogFile: "runtime/events.jsonl",
    maxEventLogBytes: 100,
    adaptive: { maxRecentEvents: 2 },
  });
  assert.deepEqual(reopened.state.recentEvents, []);
  assert.equal(reopened.controllerSnapshot, null);
  assert.equal(reopened.state.stats.incoming, 0);
});

test("repairs invalid saved counter values before incrementing them", async (t) => {
  const { root, config } = await harness(t);
  await writeFile(path.join(root, "runtime/state.json"), JSON.stringify({
    state: {
      stats: {
        incoming: "5",
        completed: -1,
        upstreamAttempts: 7,
        unexpected: 2.5,
      },
    },
  }));

  const reopened = await Store.open(root, config);
  assert.equal(reopened.state.stats.incoming, 0);
  assert.equal(reopened.state.stats.completed, 0);
  assert.equal(reopened.state.stats.upstreamAttempts, 7);
  assert.equal(reopened.state.stats.unexpected, 0);
  await reopened.record("incoming");
  assert.equal(reopened.state.stats.incoming, 1);
});
