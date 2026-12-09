import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts", "configure-opencode.js");

function run(configHome, action) {
  const result = spawnSync(process.execPath, [script, action], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome, NIMPULSE_INSTALL_STATE: path.join(configHome, "install-state.json") },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("installs and removes NVIDIA recovery while preserving existing JSONC settings", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nvidia-gateway-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configDirectory = path.join(directory, "opencode");
  await mkdir(configDirectory, { recursive: true });
  const destination = path.join(configDirectory, "opencode.jsonc");
  const original = `{
  // Preserve this project comment.
  "providers": {
    "other": { "settings": { "baseURL": "https://example.invalid/v1" } },
    "nvidia": { "settings": { "baseURL": "https://custom.example/v1", "headerTimeout": 123, "chunkTimeout": 456 } },
  },
  "plugins": [
    // Preserve this plugin-array comment.
    "existing-plugin",
  ],
  "mcp": { "servers": { "docs": { "type": "remote", "url": "https://example.invalid/mcp" } } },
}\n`;
  await writeFile(destination, original);

  run(directory, "install");
  const installedText = await readFile(destination, "utf8");
  const installed = parse(installedText);
  assert.match(installedText, /Preserve this project comment/);
  assert.match(installedText, /Preserve this plugin-array comment/);
  assert.equal(installed.plugins[0], "existing-plugin");
  assert.equal(installed.providers.other.settings.baseURL, "https://example.invalid/v1");
  assert.equal(installed.providers.nvidia.settings.baseURL, "http://127.0.0.1:47831/v1");
  assert.equal(installed.providers.nvidia.settings.headerTimeout, 900000);
  assert.equal(installed.mcp.servers.docs.type, "remote");
  assert.ok(installed.plugins.includes("existing-plugin"));
  const recovery = installed.plugins.find((entry) => entry?.options?.gateway === "nimpulse");
  assert.ok(recovery);
  assert.equal(recovery.options.port, 47831);
  assert.ok(recovery.options.nodePath);

  run(directory, "uninstall");
  const removed = parse(await readFile(destination, "utf8"));
  assert.equal(removed.providers.nvidia.settings.baseURL, "https://custom.example/v1");
  assert.equal(removed.providers.nvidia.settings.headerTimeout, 123);
  assert.equal(removed.providers.nvidia.settings.chunkTimeout, 456);
  assert.equal(removed.providers.other.settings.baseURL, "https://example.invalid/v1");
  assert.equal(removed.mcp.servers.docs.type, "remote");
  assert.ok(removed.plugins.includes("existing-plugin"));
  assert.match(await readFile(destination, "utf8"), /Preserve this plugin-array comment/);
  assert.ok(!removed.plugins.some((entry) => entry?.options?.gateway === "nimpulse"));
});

test("rejects a non-array plugins field without modifying the config", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nvidia-gateway-invalid-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configDirectory = path.join(directory, "opencode");
  await mkdir(configDirectory, { recursive: true });
  const destination = path.join(configDirectory, "opencode.json");
  const original = '{"plugins":{"not":"an array"}}\n';
  await writeFile(destination, original);
  const result = spawnSync(process.execPath, [script, "install"], {
    env: { ...process.env, XDG_CONFIG_HOME: directory },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(destination, "utf8"), original);
});

test("uninstall is unchanged when the OpenCode config directory is absent", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nvidia-gateway-uninstall-empty-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const result = run(directory, "uninstall");
  assert.equal(result.action, "unchanged");
  assert.equal(result.reason, "OpenCode config does not exist");
});

test("preserves CRLF and updates a symlink target instead of replacing the symlink", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nvidia-gateway-crlf-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configDirectory = path.join(directory, "opencode");
  await mkdir(configDirectory, { recursive: true });
  const realConfig = path.join(configDirectory, "real.jsonc");
  const destination = path.join(configDirectory, "opencode.jsonc");
  await writeFile(realConfig, '{\r\n  "mcp": {"servers": {}}\r\n}\r\n');
  await symlink(realConfig, destination);
  run(directory, "install");
  assert.match(await readFile(destination, "utf8"), /\r\n/);
  assert.equal((await lstat(destination)).isSymbolicLink(), true);
  const installed = parse(await readFile(realConfig, "utf8"));
  assert.equal(installed.providers.nvidia.settings.baseURL, "http://127.0.0.1:47831/v1");
});

test("repeated install does not rewrite an unchanged config or create another backup", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nvidia-gateway-noop-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configDirectory = path.join(directory, "opencode");
  await mkdir(configDirectory, { recursive: true });
  const destination = path.join(configDirectory, "opencode.json");
  await writeFile(destination, '{"mcp":{"servers":{}}}\n');

  run(directory, "install");
  const installed = await readFile(destination, "utf8");
  const backupsAfterFirstInstall = (await readdir(configDirectory)).filter((name) => name.includes(".backup-")).length;
  run(directory, "install");

  assert.equal(await readFile(destination, "utf8"), installed);
  const backupsAfterSecondInstall = (await readdir(configDirectory)).filter((name) => name.includes(".backup-")).length;
  assert.equal(backupsAfterSecondInstall, backupsAfterFirstInstall);
});
