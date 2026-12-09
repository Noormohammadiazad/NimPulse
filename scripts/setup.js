import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const [script, action] of [
  ["configure-opencode.js", "status"],
  ["service.js", "install"],
  ["configure-opencode.js", "install"],
  ["doctor.js", null],
]) {
  const args = [path.join(root, "scripts", script)];
  if (action) args.push(action);
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error || result.status !== 0) {
    process.exit(result.status || 1);
  }
}
console.log("NimPulse setup completed.");
