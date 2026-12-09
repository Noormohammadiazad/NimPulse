import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodePathForService } from "./node-path.js";

export const SERVICE_LABEL = "ai.opencode.nvidia-adaptive-gateway";
const SUPPORTED_PLATFORMS = new Set(["darwin", "linux", "win32"]);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(await readFile(path.join(root, "gateway.config.json"), "utf8"));
const serviceFile = "nvidia-adaptive-gateway.service";
const windowsTaskName = "OpenCode NVIDIA Adaptive Gateway";

const xml = (value) => String(value)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&apos;");

const ps = (value) => `'${String(value).replaceAll("'", "''")}'`;
const systemd = (value) => `"${String(value)
  .replaceAll("%", "%%")
  .replaceAll("$", () => "$$")
  .replaceAll("\\", "\\\\")
  .replaceAll('"', '\\"')}"`;

export function unsupportedServiceError(action, platform = process.platform) {
  return SUPPORTED_PLATFORMS.has(platform)
    ? null
    : new Error(`Service ${action} is unsupported on ${platform}.`);
}

export function renderPlist({ projectRoot, nodePath = nodePathForService(), label = SERVICE_LABEL }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(path.join(projectRoot, "src", "server.js"))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(projectRoot)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(path.join(projectRoot, "runtime", "stdout.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(projectRoot, "runtime", "stderr.log"))}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit({ projectRoot, nodePath = nodePathForService() }) {
  return `[Unit]
Description=OpenCode NVIDIA Adaptive Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${systemd(projectRoot)}
ExecStart=${systemd(nodePath)} ${systemd(path.join(projectRoot, "src", "server.js"))}
Restart=always
RestartSec=5
StandardOutput=append:${systemd(path.join(projectRoot, "runtime", "stdout.log"))}
StandardError=append:${systemd(path.join(projectRoot, "runtime", "stderr.log"))}

[Install]
WantedBy=default.target
`;
}

export function renderWindowsTaskScript({ projectRoot, nodePath = nodePathForService(), taskName = windowsTaskName }) {
  return `$ErrorActionPreference = 'Stop'
$taskName = ${ps(taskName)}
$node = ${ps(nodePath)}
$server = ${ps(path.join(projectRoot, "src", "server.js"))}
$workingDirectory = ${ps(projectRoot)}
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited

function Install-GatewayTask {
  $action = New-ScheduledTaskAction -Execute $node -Argument ('"{0}"' -f $server) -WorkingDirectory $workingDirectory
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'NIMPULSE_MANAGED: NimPulse gateway' -Force | Out-Null
}

function Start-GatewayTask {
  if (-not (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) { Install-GatewayTask }
  Start-ScheduledTask -TaskName $taskName
}

function Assert-GatewayOwnership {
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if (-not $task) { return }
  $known = $task.Description -match 'NIMPULSE_MANAGED' -or
    $task.Actions[0].Arguments -match 'nimpulse|nvidia-adaptive-gateway'
  if (-not $known) { throw "An unrelated Scheduled Task already owns $taskName" }
}

$actionName = $args[0]
if ($actionName -in @('install', 'uninstall')) { Assert-GatewayOwnership }
switch ($actionName) {
  'install' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Install-GatewayTask
    if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
    Start-ScheduledTask -TaskName $taskName
  }
  'ensure' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) { Install-GatewayTask; Start-ScheduledTask -TaskName $taskName }
    elseif ($task.State -ne 'Running') { Start-ScheduledTask -TaskName $taskName }
  }
  'restart' { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; Start-GatewayTask }
  'start' { Start-GatewayTask }
  'stop' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) { Stop-ScheduledTask -TaskName $taskName }
  }
  'uninstall' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
      Stop-ScheduledTask -TaskName $taskName
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
  }
  'status' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) { 'Missing' } else { [string]$task.State }
  }
  default { throw "Unknown service action: $actionName" }
}
`;
}

function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 15000,
    killSignal: "SIGTERM",
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(result.error?.message || result.stderr?.trim() || result.stdout?.trim() || `${command} exited with ${result.status}`);
  }
  return result;
}

const domain = () => `gui/${process.getuid()}`;
const plistPath = () => path.join(os.homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
const systemdPath = () => path.join(os.homedir(), ".config", "systemd", "user", serviceFile);
const windowsScriptPath = () => path.join(root, "runtime", "service-windows.ps1");
const ownershipPath = path.join(root, "runtime", "service-ownership.json");

function legacyDefinition(content) {
  return /(?:nimpulse|nvidia-adaptive-gateway)[^"'\n]*src[\\/]server\.js/i.test(content) || /nvidia-adaptive-gateway/i.test(content);
}

async function assertManage(file, desired, manager) {
  const existing = await readFile(file, "utf8").catch(() => null);
  if (existing === null || existing.trim() === desired.trim() || legacyDefinition(existing)) return;
  throw new Error(`Refusing to modify an unrelated ${manager} definition at ${file}`);
}

async function assertRemovable(file, desired, manager) {
  const existing = await readFile(file, "utf8").catch(() => null);
  if (existing === null || existing.trim() === desired.trim() || legacyDefinition(existing)) return;
  throw new Error(`Refusing to remove an unrecognized ${manager} definition at ${file}`);
}

async function writeOwnership(manager) {
  await mkdir(path.dirname(ownershipPath), { recursive: true });
  await writeFile(ownershipPath, `${JSON.stringify({ manager, projectRoot: root }, null, 2)}\n`, { mode: 0o600 });
}

function macLoaded() {
  return run("launchctl", ["print", `${domain()}/${SERVICE_LABEL}`], { allowFailure: true }).status === 0;
}

async function macInstall() {
  await mkdir(path.dirname(plistPath()), { recursive: true });
  const desired = renderPlist({ projectRoot: root });
  await assertManage(plistPath(), desired, "LaunchAgent");
  const previous = await readFile(plistPath(), "utf8").catch(() => null);
  if (previous === desired && macLoaded() && await gatewayHealthy()) {
    return "LaunchAgent already current and healthy";
  }
  const temporary = `${plistPath()}.${process.pid}.tmp`;
  await writeFile(temporary, desired, { mode: 0o600 });
  run("plutil", ["-lint", temporary]);
  await rename(temporary, plistPath());
  if (macLoaded()) run("launchctl", ["bootout", domain(), plistPath()]);
  run("launchctl", ["bootstrap", domain(), plistPath()]);
  await writeOwnership("launchd");
  return "LaunchAgent installed";
}

async function linuxInstall() {
  const desired = renderSystemdUnit({ projectRoot: root });
  await assertManage(systemdPath(), desired, "systemd");
  const wasActive = run("systemctl", ["--user", "is-active", "--quiet", serviceFile], { allowFailure: true }).status === 0;
  await mkdir(path.dirname(systemdPath()), { recursive: true });
  await writeFile(systemdPath(), desired, { mode: 0o600 });
  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", "--now", serviceFile]);
  if (wasActive) run("systemctl", ["--user", "restart", serviceFile]);
  await writeOwnership("systemd-user");
  return "systemd user service installed";
}

async function windowsInvoke(action) {
  await mkdir(path.dirname(windowsScriptPath()), { recursive: true });
  await writeFile(windowsScriptPath(), `\uFEFF${renderWindowsTaskScript({ projectRoot: root })}`, { mode: 0o600 });
  const result = run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    windowsScriptPath(),
    action,
  ]);
  return result.stdout.trim();
}

async function install() {
  await mkdir(path.join(root, "runtime"), { recursive: true });
  if (process.platform === "darwin") return macInstall();
  if (process.platform === "linux") return linuxInstall();
  if (process.platform === "win32") {
    await windowsInvoke("install");
    await writeOwnership("windows-task-scheduler");
    return "Windows Scheduled Task installed";
  }
  throw new Error(`Automatic service installation is unsupported on ${process.platform}; use npm start.`);
}

async function ensure() {
  if (process.platform === "darwin") {
    if (macLoaded()) {
      if (await gatewayHealthy()) return "LaunchAgent already healthy";
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (await gatewayHealthy()) return "LaunchAgent healthy after grace";
      await assertManage(plistPath(), renderPlist({ projectRoot: root }), "LaunchAgent");
      run("launchctl", ["kickstart", "-k", `${domain()}/${SERVICE_LABEL}`]);
    } else await macInstall();
    return "LaunchAgent ensured";
  }
  if (process.platform === "linux") {
    const active = run("systemctl", ["--user", "is-active", "--quiet", serviceFile], { allowFailure: true }).status === 0;
    if (active) {
      if (await gatewayHealthy()) return "systemd service already healthy";
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (await gatewayHealthy()) return "systemd service healthy after grace";
      await assertManage(systemdPath(), renderSystemdUnit({ projectRoot: root }), "systemd");
      run("systemctl", ["--user", "restart", serviceFile]);
    } else await linuxInstall();
    return "systemd user service ensured";
  }
  if (process.platform === "win32") {
    await windowsInvoke("ensure");
    return "Windows Scheduled Task ensured";
  }
  throw new Error(`Automatic service recovery is unsupported on ${process.platform}; use npm start.`);
}

async function restart() {
  if (process.platform === "darwin") run("launchctl", ["kickstart", "-k", `${domain()}/${SERVICE_LABEL}`]);
  else if (process.platform === "linux") run("systemctl", ["--user", "restart", serviceFile]);
  else if (process.platform === "win32") await windowsInvoke("restart");
  else throw new Error(`Service restart is unsupported on ${process.platform}.`);
  return "Service restarted";
}

async function stop() {
  if (process.platform === "darwin") {
    await assertRemovable(plistPath(), renderPlist({ projectRoot: root }), "LaunchAgent");
    if (macLoaded()) run("launchctl", ["bootout", domain(), plistPath()]);
  } else if (process.platform === "linux") {
    await assertRemovable(systemdPath(), renderSystemdUnit({ projectRoot: root }), "systemd");
    const result = run("systemctl", ["--user", "stop", serviceFile], { allowFailure: true });
    if (result.status !== 0 && !/not found|not loaded|does not exist/i.test(result.stderr)) {
      throw new Error(result.stderr || "Could not stop the systemd service");
    }
    if (run("systemctl", ["--user", "is-active", "--quiet", serviceFile], { allowFailure: true }).status === 0) {
      throw new Error("The systemd service is still active after stop.");
    }
  } else if (process.platform === "win32") {
    await windowsInvoke("stop");
  } else {
    throw unsupportedServiceError("stop");
  }
  return "Service stopped";
}

async function uninstall() {
  if (process.platform === "darwin") {
    await assertRemovable(plistPath(), renderPlist({ projectRoot: root }), "LaunchAgent");
    if (macLoaded()) run("launchctl", ["bootout", domain(), plistPath()]);
    await unlink(plistPath()).catch((error) => { if (error.code !== "ENOENT") throw error; });
  } else if (process.platform === "linux") {
    await assertRemovable(systemdPath(), renderSystemdUnit({ projectRoot: root }), "systemd");
    const result = run("systemctl", ["--user", "disable", "--now", serviceFile], { allowFailure: true });
    if (result.status !== 0 && !/not found|not loaded|does not exist|disabled/i.test(result.stderr)) {
      throw new Error(result.stderr || "Could not disable the systemd service");
    }
    if (run("systemctl", ["--user", "is-active", "--quiet", serviceFile], { allowFailure: true }).status === 0) {
      throw new Error("The systemd service is still active after disable.");
    }
    await unlink(systemdPath()).catch((error) => { if (error.code !== "ENOENT") throw error; });
    run("systemctl", ["--user", "daemon-reload"]);
  } else if (process.platform === "win32") {
    await windowsInvoke("uninstall");
  } else {
    throw unsupportedServiceError("uninstall");
  }
  await unlink(ownershipPath).catch(() => {});
  return "Service definition removed";
}

export async function serviceStatus() {
  if (process.platform === "darwin") return { manager: "launchd", loaded: macLoaded() };
  if (process.platform === "linux") {
    const result = run("systemctl", ["--user", "is-active", serviceFile], { allowFailure: true });
    return { manager: "systemd-user", loaded: result.stdout.trim() === "active", state: result.stdout.trim() };
  }
  if (process.platform === "win32") {
    const state = await windowsInvoke("status");
    return { manager: "windows-task-scheduler", loaded: state === "Running", state };
  }
  return { manager: "manual", loaded: false, state: "unsupported" };
}

export async function gatewayHealthy() {
  try {
    const urlHost = config.listen.host.includes(":") ? `[${config.listen.host}]` : config.listen.host;
    const response = await fetch(`http://${urlHost}:${config.listen.port}/__gateway/health`, {
      signal: AbortSignal.timeout(2000),
    });
    const body = await response.json();
    return response.ok && body.ok === true;
  } catch {
    return false;
  }
}

async function waitForHealth(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await gatewayHealthy()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The service started but the gateway did not become healthy. Run npm run doctor for diagnostics.");
}

async function main() {
  const action = process.argv[2] ?? "status";
  if (action === "ensure" && await gatewayHealthy()) {
    console.log(JSON.stringify({ ok: true, action, healthy: true, recovered: false }));
    return;
  }
  if (action === "status") {
    const healthy = await gatewayHealthy();
    console.log(JSON.stringify({ ok: healthy, action, healthy, platform: process.platform, service: await serviceStatus() }, null, 2));
    if (!healthy) process.exitCode = 1;
    return;
  }
  if (action === "stop") {
    console.log(JSON.stringify({ ok: true, action, result: await stop() }, null, 2));
    return;
  }
  if (action === "uninstall") {
    console.log(JSON.stringify({ ok: true, action, result: await uninstall() }, null, 2));
    return;
  }

  const result = action === "install" ? await install()
    : action === "ensure" ? await ensure()
      : action === "restart" ? await restart()
        : (() => { throw new Error(`Unknown action: ${action}`); })();
  await waitForHealth();
  console.log(JSON.stringify({ ok: true, action, healthy: true, result }, null, 2));
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
