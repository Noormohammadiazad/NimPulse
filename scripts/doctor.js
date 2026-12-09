import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { validateGatewayConfig } from "../src/config.js";
import { renderPlist, renderSystemdUnit, renderWindowsTaskScript, serviceStatus } from "./service.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const add = (name, ok, details = {}) => results.push({ name, ok, ...details });
const exists = async (file) => access(file).then(() => true, () => false);

let config;
try {
  config = JSON.parse(await readFile(path.join(root, "gateway.config.json"), "utf8"));
  add("configuration-json", true);
} catch (error) {
  add("configuration-json", false, { message: error.message });
}

if (config) {
  try {
    validateGatewayConfig(config);
    add("gateway-runtime-config", true);
  } catch (error) {
    add("gateway-runtime-config", false, { message: error.message });
  }
  const major = Number(process.versions.node.split(".")[0]);
  add("node-version", major >= 22, { version: process.version, required: ">=22" });
  add("loopback-only", new Set(["127.0.0.1", "::1", "localhost"]).has(config.listen?.host), {
    host: config.listen?.host,
  });
  add("secure-upstream", new URL(config.upstreamBaseURL).protocol === "https:", {
    upstreamBaseURL: config.upstreamBaseURL,
  });
  add("configuration-installer-dependency", await exists(path.join(root, "node_modules", "jsonc-parser", "package.json")));
  add("opencode-plugin-dependency", await exists(path.join(root, "node_modules", "@opencode", "plugin", "package.json")));

  const urlHost = config.listen.host.includes(":") ? `[${config.listen.host}]` : config.listen.host;
  const baseURL = `http://${urlHost}:${config.listen.port}${config.localBasePath}`;
  try {
    const directory = process.env.XDG_CONFIG_HOME
      ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
      : path.join(os.homedir(), ".config", "opencode");
    let openCodePath = path.join(directory, "opencode.jsonc");
    if (!await exists(openCodePath)) openCodePath = path.join(directory, "opencode.json");
    const text = await readFile(openCodePath, "utf8");
    const errors = [];
    const openCode = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
    if (errors.length > 0) throw new Error("OpenCode config is invalid JSONC");
    const settings = openCode.providers?.nvidia?.settings ?? {};
    add("opencode-base-url", settings.baseURL === baseURL, {
      expected: baseURL,
      actual: settings.baseURL ?? null,
    });
    const headerTimeout = Number(settings.headerTimeout ?? 0);
    const chunkTimeout = Number(settings.chunkTimeout ?? 0);
    add("opencode-timeout-budget", headerTimeout >= config.maxElapsedMs + 60000 && chunkTimeout >= config.maxElapsedMs + 60000, {
      headerTimeout,
      chunkTimeout,
      gatewayRetryBudget: config.maxElapsedMs,
    });
    const pluginConfigured = (openCode.plugins ?? []).some((entry) =>
      entry?.package === path.join(root, "opencode-plugin") &&
      entry?.options?.gateway === "nimpulse" &&
      entry?.options?.host === config.listen.host &&
      entry?.options?.port === config.listen.port);
    add("opencode-recovery-plugin", pluginConfigured);
  } catch (error) {
    add("opencode-configuration", false, { message: error.message });
  }

  try {
    const response = await fetch(`http://${urlHost}:${config.listen.port}/__gateway/health`, {
      signal: AbortSignal.timeout(3000),
    });
    const health = await response.json();
    add("gateway-health", response.ok && health.ok === true, {
      active: health.active,
      queued: health.queued,
      boundary: health.adaptive?.rate?.boundary,
      target: health.adaptive?.rate?.target,
      concurrency: health.adaptive?.concurrency,
    });
  } catch (error) {
    add("gateway-health", false, {
      message: error.message,
      hint: "This is a local gateway availability problem, not an NVIDIA rate limit. Run npm run service:ensure.",
    });
  }

  try {
    if (process.platform === "darwin") {
      const file = path.join(os.homedir(), "Library", "LaunchAgents", "ai.opencode.nvidia-adaptive-gateway.plist");
      add("service-current-path", await readFile(file, "utf8") === renderPlist({ projectRoot: root }));
    } else if (process.platform === "linux") {
      const file = path.join(os.homedir(), ".config", "systemd", "user", "nvidia-adaptive-gateway.service");
      add("service-current-path", await readFile(file, "utf8") === renderSystemdUnit({ projectRoot: root }));
    } else if (process.platform === "win32") {
      const file = path.join(root, "runtime", "service-windows.ps1");
      add("service-current-path", await readFile(file, "utf8") === `\uFEFF${renderWindowsTaskScript({ projectRoot: root })}`);
    } else {
      add("service-manager", false, { message: `Use npm start on unsupported platform ${process.platform}` });
    }
    try {
      const manager = await serviceStatus();
      add("service-manager-loaded", manager.loaded === true, manager);
    } catch (error) {
      add("service-manager-loaded", false, { message: error.message });
    }
  } catch (error) {
    add("service-current-path", false, { message: error.message });
  }
}

const ok = results.length > 0 && results.every((result) => result.ok);
console.log(JSON.stringify({ ok, projectRoot: root, platform: process.platform, results }, null, 2));
process.exitCode = ok ? 0 : 1;
