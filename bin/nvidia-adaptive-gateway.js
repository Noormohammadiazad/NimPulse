#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [command = "doctor", ...rest] = process.argv.slice(2);
const targets = {
  start: ["src/server.js"],
  setup: ["scripts/setup.js"],
  doctor: ["scripts/doctor.js"],
  service: ["scripts/service.js"],
  configure: ["scripts/configure-opencode.js"],
};
const target = targets[command];
if (!target) {
  console.error("Usage: nimpulse <start|setup|doctor|service|configure> [arguments]");
  process.exit(1);
}
const result = spawnSync(process.execPath, [path.join(root, ...target), ...rest], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
