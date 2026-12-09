import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const [script, action] of [
  ["configure-opencode.js", "uninstall"],
  ["service.js", "uninstall"],
]) {
  const result = spawnSync(process.execPath, [path.join(root, "scripts", script), action], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error || result.status !== 0) process.exit(result.status || 1);
}
console.log("NimPulse configuration and service were removed.");
