import test from "node:test";
import assert from "node:assert/strict";
import { isConnectionRefusedMessage } from "../opencode-plugin/recovery.js";

test("recovery targets local connection refusal only", () => {
  assert.equal(isConnectionRefusedMessage("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"), true);
  assert.equal(isConnectionRefusedMessage("connect ECONNREFUSED 127.0.0.1:47831"), true);
  assert.equal(isConnectionRefusedMessage("Too Many Requests 429"), false);
  assert.equal(isConnectionRefusedMessage("Service temporarily overloaded"), false);
  assert.equal(isConnectionRefusedMessage("router queue max_wait_ms limit reached"), false);
  assert.equal(isConnectionRefusedMessage("Invalid API key"), false);
});
