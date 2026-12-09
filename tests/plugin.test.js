import test from "node:test";
import assert from "node:assert/strict";
import plugin, { localTitle } from "../opencode-plugin/index.js";

function createContext() {
  const hooks = new Map();
  return {
    hooks,
    context: {
      options: { host: "127.0.0.1", port: 47831 },
      session: {
        async hook(name, handler) {
          hooks.set(name, handler);
          return { dispose() {} };
        },
      },
    },
  };
}

const localRequest = (sessionID) => ({
  sessionID,
  request: { url: "http://127.0.0.1:47831/v1/chat/completions" },
});

test("coalesces health checks and reuses a short positive cache", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  t.after(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  });
  let now = 1_800_000_000_000;
  let checks = 0;
  Date.now = () => now;
  globalThis.fetch = async () => {
    checks += 1;
    await Promise.resolve();
    return { ok: true, async json() { return { ok: true }; } };
  };

  const { hooks, context } = createContext();
  const cleanup = await plugin.setup(context);
  const request = hooks.get("http.request");
  await Promise.all([request(localRequest("one")), request(localRequest("two"))]);
  await request(localRequest("three"));
  assert.equal(checks, 1);

  now += 1001;
  await request(localRequest("four"));
  assert.equal(checks, 2);
  await cleanup();
});

test("bounds remembered local sessions and expires idle session entries", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  t.after(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  });
  let now = 1_800_000_000_000;
  Date.now = () => now;
  globalThis.fetch = async () => ({ ok: true, async json() { return { ok: true }; } });

  const { hooks, context } = createContext();
  const cleanup = await plugin.setup(context);
  const request = hooks.get("http.request");
  const retry = hooks.get("retry");
  for (let index = 0; index < 4100; index += 1) {
    await request(localRequest(`session-${index}`));
  }

  const evicted = { sessionID: "session-0", error: { message: "ECONNREFUSED" }, attempt: 1 };
  await retry(evicted);
  assert.equal(evicted.decision, undefined);

  const retained = { sessionID: "session-4099", error: { message: "ECONNREFUSED" }, attempt: 1 };
  await retry(retained);
  assert.deepEqual(retained.decision, { retry: true, delay: 250 });

  now += 60 * 60 * 1000 + 1;
  const expired = { sessionID: "session-4099", error: { message: "ECONNREFUSED" }, attempt: 1 };
  await retry(expired);
  assert.equal(expired.decision, undefined);
  await cleanup();
});

test("uses the latest text prompt for a local NVIDIA session title", () => {
  const title = localTitle([
    { role: "user", content: [{ type: "text", text: "Earlier request" }] },
    { role: "assistant", content: [{ type: "text", text: "Earlier response" }] },
    { role: "user", content: [{ type: "text", text: "  Fix   this bug\nplease " }] },
  ]);
  assert.equal(title, "Fix this bug please");
});

test("the NVIDIA title hook supplies a local result", async () => {
  const { hooks, context } = createContext();
  const cleanup = await plugin.setup(context);
  const event = {
    messages: [{ role: "user", content: [{ type: "text", text: "Fix the queue timeout" }] }],
  };

  await hooks.get("title")(event);
  assert.equal(event.result, "Fix the queue timeout");
  await cleanup();
});

test("bounds local titles and leaves image-only prompts to OpenCode", () => {
  const long = "ا".repeat(90);
  assert.equal(localTitle([{ role: "user", content: [{ type: "text", text: long }] }]), `${"ا".repeat(80)}…`);
  assert.equal(localTitle([{ role: "user", content: [{ type: "media", media: {} }] }]), undefined);
  assert.equal(localTitle([]), undefined);
});
