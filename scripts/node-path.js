import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

function validNode(candidate) {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
    const result = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 3000 });
    const major = Number(result.stdout?.trim().match(/^v(\d+)\./)?.[1]);
    return result.status === 0 && major >= 22;
  } catch {
    return false;
  }
}

function pathNode() {
  if (process.platform === "win32") return null;
  const shell = process.env.SHELL || "/bin/sh";
  const result = spawnSync(shell, ["-lc", "command -v node"], {
    encoding: "utf8",
    timeout: 3000,
  });
  const candidate = result.stdout?.trim().split(/\r?\n/).at(-1);
  return result.status === 0 && candidate ? candidate : null;
}

export function nodePathForService() {
  const override = process.env.NVIDIA_GATEWAY_NODE;
  if (validNode(override)) return override;

  const current = process.execPath;
  const detected = pathNode();
  if (validNode(detected) && validNode(current)) {
    try {
      if (realpathSync(detected) === realpathSync(current)) return detected;
    } catch {
      // Fall through to the known-good current interpreter.
    }
  }
  if (validNode(current)) return current;
  if (validNode(detected)) return detected;
  throw new Error("Node.js 22 or newer is required to run NimPulse services.");
}
