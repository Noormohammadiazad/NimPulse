import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  renderPlist,
  renderSystemdUnit,
  renderWindowsTaskScript,
  SERVICE_LABEL,
  unsupportedServiceError,
} from "../scripts/service.js";

const projectRoot = path.join(path.sep, "archive", "AI & Tools", "nimpulse");

test("renders a relocatable LaunchAgent from the current project path", () => {
  const plist = renderPlist({ projectRoot, nodePath: "/opt/node/bin/node" });
  assert.match(plist, new RegExp(SERVICE_LABEL));
  assert.match(plist, /\/opt\/node\/bin\/node/);
  assert.match(plist, /AI &amp; Tools/);
  assert.ok(plist.includes(path.join("archive", "AI &amp; Tools", "nimpulse", "src", "server.js")));
  assert.ok(!plist.includes("/Users/mohammadali"));
  assert.match(plist, /<key>KeepAlive<\/key>/);
});

test("renders a restarting Linux systemd user service with quoted paths", () => {
  const unit = renderSystemdUnit({ projectRoot, nodePath: "/opt/node/bin/node" });
  assert.match(unit, /Type=simple/);
  assert.match(unit, /Restart=always/);
  assert.match(unit, /RestartSec=5/);
  assert.match(unit, /WantedBy=default.target/);
  assert.ok(unit.includes("/opt/node/bin/node"));
  assert.ok(unit.includes("AI & Tools"));
  assert.ok(!unit.includes("/Users/mohammadali"));
});

test("escapes literal dollar, percent, quotes, and Unicode in systemd definitions", () => {
  const unit = renderSystemdUnit({
    projectRoot: "/opt/پروژه $cash %percent \"quoted\"",
    nodePath: "/opt/node/bin/node",
  });
  assert.ok(unit.includes("$$cash"));
  assert.ok(unit.includes("%%percent"));
  assert.ok(unit.includes("\\\"quoted\\\""));
  assert.ok(unit.includes("پروژه"));
});

test("renders a Windows Scheduled Task with logon and failure recovery", () => {
  const script = renderWindowsTaskScript({ projectRoot, nodePath: "C:\\Node\\node.exe" });
  assert.match(script, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(script, /RestartCount 999/);
  assert.match(script, /RestartInterval/);
  assert.match(script, /ExecutionTimeLimit/);
  assert.ok(script.includes("C:\\Node\\node.exe"));
  assert.ok(script.includes("AI & Tools"));
  assert.ok(!script.includes("/Users/mohammadali"));
});

test("reports unsupported platforms instead of claiming service actions succeeded", () => {
  assert.equal(unsupportedServiceError("stop", "darwin"), null);
  assert.equal(unsupportedServiceError("uninstall", "linux"), null);
  assert.match(unsupportedServiceError("stop", "freebsd").message, /unsupported on freebsd/);
  assert.match(unsupportedServiceError("uninstall", "freebsd").message, /unsupported on freebsd/);
});
