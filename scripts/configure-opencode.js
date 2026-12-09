import { chmod, copyFile, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits, modify, parse } from "jsonc-parser";
import { nodePathForService } from "./node-path.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gateway = JSON.parse(await readFile(path.join(root, "gateway.config.json"), "utf8"));
const pluginMarker = "nimpulse";
const legacyPluginMarkers = new Set([pluginMarker, "nimpace", "nvidia-adaptive-gateway"]);
const pluginEntry = {
  package: path.join(root, "opencode-plugin"),
  options: {
    gateway: pluginMarker,
    host: gateway.listen.host,
    port: gateway.listen.port,
    startupTimeoutMs: 60000,
    nodePath: nodePathForService(),
  },
};
const urlHost = gateway.listen.host.includes(":") ? `[${gateway.listen.host}]` : gateway.listen.host;
const baseURL = `http://${urlHost}:${gateway.listen.port}${gateway.localBasePath}`;
const statePath = process.env.NIMPULSE_INSTALL_STATE ?? path.join(root, "runtime", "opencode-install.json");
const managedTimeouts = { headerTimeout: 900000, chunkTimeout: 900000 };

function configDirectory() {
  return process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(os.homedir(), ".config", "opencode");
}

async function configPath() {
  const directory = configDirectory();
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const candidate = path.join(directory, name);
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // Try the next supported file name.
    }
  }
  return path.join(directory, "opencode.json");
}

async function resolvedPath(destination) {
  return realpath(destination).catch(() => destination);
}

function decode(text) {
  const errors = [];
  const value = text.trim() ? parse(text, errors, { allowTrailingComma: true, disallowComments: false }) : {};
  if (errors.length > 0) throw new Error("OpenCode config contains invalid JSONC; no changes were written.");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OpenCode config must contain a JSON object; no changes were written.");
  }
  return value;
}

function edit(text, keys, value, options = {}) {
  const formattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
  const edits = modify(text, keys, value, { formattingOptions, ...options });
  return applyEdits(text, edits);
}

function pluginsOf(current) {
  if (current.plugins === undefined) return { present: false, entries: [] };
  if (!Array.isArray(current.plugins)) {
    throw new Error("OpenCode config field 'plugins' must be an array; it was not changed.");
  }
  return { present: true, entries: current.plugins };
}

function isOurPlugin(entry) {
  if (typeof entry === "string") return entry === pluginEntry.package;
  return legacyPluginMarkers.has(entry?.options?.gateway) || entry?.package === pluginEntry.package;
}

function isCurrentPlugin(entry) {
  return entry?.package === pluginEntry.package &&
    entry?.options?.gateway === pluginMarker &&
    entry?.options?.host === pluginEntry.options.host &&
    entry?.options?.port === pluginEntry.options.port;
}

async function withLock(destination, operation) {
  const lockPath = `${destination}.nimpulse.lock`;
  let handle;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      handle = await open(lockPath, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (!handle) throw new Error("Could not acquire the OpenCode config lock; another installer may be active.");
  try {
    return await operation();
  } finally {
    await handle.close();
    await unlink(lockPath).catch(() => {});
  }
}

async function writeAtomic(destination, text) {
  const info = await stat(destination).catch(() => null);
  if (info) {
    const backup = `${destination}.backup-${new Date().toISOString().replaceAll(":", "-")}`;
    await copyFile(destination, backup);
    await chmod(backup, 0o600);
  }
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", info?.mode ?? 0o600);
  await handle.writeFile(text.endsWith("\n") ? text : `${text}\n`, "utf8");
  await handle.close();
  await rename(temporary, destination);
}

async function readInstallState() {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("The saved OpenCode installation state is invalid; it was not overwritten.");
  }
}

async function writeInstallState(settings) {
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify({ version: 1, settings }, null, 2)}\n`, { mode: 0o600 });
}

function installPlugins(text, current) {
  const { present, entries } = pluginsOf(current);
  const managedIndices = entries.map((entry, index) => isOurPlugin(entry) ? index : -1).filter((index) => index >= 0);
  if (managedIndices.length === 0) {
    return present
      ? edit(text, ["plugins", -1], pluginEntry, { isArrayInsertion: true })
      : edit(text, ["plugins"], [pluginEntry]);
  }

  let result = text;
  for (const index of managedIndices.slice(1).reverse()) {
    result = edit(result, ["plugins", index], undefined);
  }
  return edit(result, ["plugins", managedIndices[0]], pluginEntry);
}

function uninstallPlugins(text, current) {
  const { entries } = pluginsOf(current);
  const managedIndices = entries.map((entry, index) => isOurPlugin(entry) ? index : -1)
    .filter((index) => index >= 0)
    .sort((a, b) => b - a);
  let result = text;
  for (const index of managedIndices) result = edit(result, ["plugins", index], undefined);
  return { text: result, changed: managedIndices.length > 0 };
}

async function install() {
  const destination = await resolvedPath(await configPath());
  await mkdir(path.dirname(destination), { recursive: true });
  return withLock(destination, async () => {
    let text = await readFile(destination, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "{}\n";
      throw error;
    });
    const originalText = text;
    const current = decode(text);
    const previousState = await readInstallState();
    const currentSettings = current.providers?.nvidia?.settings ?? {};
    const previousSettings = previousState?.settings ?? (currentSettings.baseURL === baseURL ? {} : currentSettings);

    text = installPlugins(text, current);
    for (const [keys, value] of [
      [["$schema"], "https://opencode.ai/config.json"],
      [["providers", "nvidia", "settings", "baseURL"], baseURL],
      [["providers", "nvidia", "settings", "headerTimeout"], managedTimeouts.headerTimeout],
      [["providers", "nvidia", "settings", "chunkTimeout"], managedTimeouts.chunkTimeout],
    ]) {
      text = edit(text, keys, value);
    }
    decode(text);
    if (text !== originalText) await writeAtomic(destination, text);
    if (!previousState) await writeInstallState(previousSettings);
    return { action: "installed", config: destination, baseURL, plugin: pluginEntry.package };
  });
}

async function uninstall() {
  const destination = await resolvedPath(await configPath());
  const configExists = await stat(destination).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!configExists) {
    return { action: "unchanged", reason: "OpenCode config does not exist" };
  }
  return withLock(destination, async () => {
    let text = await readFile(destination, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (text === null) return { action: "unchanged", reason: "OpenCode config does not exist" };
    const current = decode(text);
    const previousState = await readInstallState();
    const previousSettings = previousState?.settings ?? {};
    const currentSettings = current.providers?.nvidia?.settings ?? {};
    const pluginResult = uninstallPlugins(text, current);
    text = pluginResult.text;
    let settingsChanged = false;

    for (const key of ["baseURL", "headerTimeout", "chunkTimeout"]) {
      const installedValue = key === "baseURL" ? baseURL : managedTimeouts[key];
      if (currentSettings[key] !== installedValue) continue;
      settingsChanged = true;
      const previousValue = previousSettings[key];
      text = edit(text, ["providers", "nvidia", "settings", key], previousValue);
    }

    if (!pluginResult.changed && !settingsChanged) {
      return { action: "unchanged", config: destination };
    }
    decode(text);
    await writeAtomic(destination, text);
    await unlink(statePath).catch(() => {});
    return { action: "uninstalled", config: destination };
  });
}

async function status() {
  const destination = await resolvedPath(await configPath());
  const text = await readFile(destination, "utf8").catch(() => null);
  if (text === null) return { action: "status", configured: false, config: destination };
  const current = decode(text);
  pluginsOf(current);
  const settings = current.providers?.nvidia?.settings ?? {};
  return {
    action: "status",
    configured: settings.baseURL === baseURL && (current.plugins ?? []).some(isCurrentPlugin),
    config: destination,
    baseURL: settings.baseURL ?? null,
    pluginConfigured: (current.plugins ?? []).some(isCurrentPlugin),
  };
}

async function main() {
  const action = process.argv[2] ?? "status";
  const result = action === "install" ? await install()
    : action === "uninstall" ? await uninstall()
      : action === "status" ? await status()
        : (() => { throw new Error("Use install, uninstall, or status."); })();
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
