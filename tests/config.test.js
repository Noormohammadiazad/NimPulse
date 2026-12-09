import test from "node:test";
import assert from "node:assert/strict";
import { validateGatewayConfig } from "../src/config.js";

const config = (overrides = {}) => ({
  listen: { host: "127.0.0.1", port: 47831 },
  upstreamBaseURL: "https://integrate.api.nvidia.com/v1",
  ...overrides,
});

test("accepts the default loopback and HTTPS gateway configuration", () => {
  assert.equal(validateGatewayConfig(config()), true);
});

test("rejects a listener outside loopback", () => {
  assert.throws(() => validateGatewayConfig(config({
    listen: { host: "0.0.0.0", port: 47831 },
  })), /loopback/);
});

test("rejects invalid listener ports", () => {
  assert.throws(() => validateGatewayConfig(config({
    listen: { host: "127.0.0.1", port: 0 },
  })), /listen.port/);
});

test("rejects insecure or credential-bearing upstream URLs", () => {
  assert.throws(() => validateGatewayConfig(config({ upstreamBaseURL: "http://example.com/v1" })), /HTTPS/);
  assert.throws(() => validateGatewayConfig(config({ upstreamBaseURL: "https://user:pass@example.com/v1" })), /credentials/);
  assert.throws(() => validateGatewayConfig(config({ upstreamBaseURL: "https://example.com/v1?token=secret" })), /query/);
});
