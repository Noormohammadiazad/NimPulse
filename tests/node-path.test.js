import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { nodePathForService } from "../scripts/node-path.js";

test("resolves an existing absolute Node interpreter", () => {
  const result = nodePathForService();
  assert.equal(path.isAbsolute(result), true);
  assert.equal(existsSync(result), true);
});

test("rejects an invalid runtime override", { skip: process.platform === "win32" }, () => {
  const previous = process.env.NVIDIA_GATEWAY_NODE;
  process.env.NVIDIA_GATEWAY_NODE = "/bin/false";
  try {
    assert.notEqual(nodePathForService(), "/bin/false");
  } finally {
    if (previous === undefined) delete process.env.NVIDIA_GATEWAY_NODE;
    else process.env.NVIDIA_GATEWAY_NODE = previous;
  }
});

test("honors an explicit valid runtime override", () => {
  const previous = process.env.NVIDIA_GATEWAY_NODE;
  process.env.NVIDIA_GATEWAY_NODE = process.execPath;
  try {
    assert.equal(nodePathForService(), process.execPath);
  } finally {
    if (previous === undefined) delete process.env.NVIDIA_GATEWAY_NODE;
    else process.env.NVIDIA_GATEWAY_NODE = previous;
  }
});
