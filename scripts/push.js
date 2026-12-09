import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = process.env.NIMPACE_PROJECT_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
if (!existsSync(path.join(root, ".git"))) {
  throw new Error("No Git repository exists here. Provide the repository URL before running the push workflow.");
}

function run(command, args, { allowFailure = false, env = {} } = {}) {
  const commandArgs = command === "git"
    ? ["--git-dir", path.join(root, ".git"), "--work-tree", root, ...args]
    : args;
  const result = spawnSync(command, commandArgs, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 10 * 1024 * 1024,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(result.error?.message || result.stderr?.trim() || result.stdout?.trim() || `${command} failed`);
  }
  return result;
}

run("git", ["config", "--local", "user.name", "Noormohammadiazad"]);
run("git", ["config", "--local", "user.email", "Noormohammadiazad@users.noreply.github.com"]);
run("git", ["remote", "get-url", "origin"]);
const currentBranch = run("git", ["symbolic-ref", "--short", "-q", "HEAD"], { allowFailure: true }).stdout.trim();
if (currentBranch !== "main") run("git", ["checkout", "-q", "-B", "main"]);
const hasHead = run("git", ["rev-parse", "--verify", "HEAD"], { allowFailure: true }).status === 0;
const message = process.argv[2] || (hasHead ? run("git", ["log", "-1", "--format=%B"]).stdout.trim() : "Initial commit");
run(npmCommand, ["run", "verify"]);
run("git", ["add", "-A"]);

if (hasHead) {
  const count = Number(run("git", ["rev-list", "--count", "HEAD"]).stdout.trim());
  if (count === 1) {
    const args = ["commit", "-q", "--amend"];
    if (process.argv[2]) args.push("-m", message);
    else args.push("--no-edit");
    run("git", args);
  } else {
    const temporary = `nimpulse-rolling-${Date.now()}`;
    run("git", ["checkout", "-q", "--orphan", temporary]);
    run("git", ["add", "-A"]);
    run("git", ["commit", "-q", "-m", message]);
    run("git", ["branch", "-q", "-M", temporary, "main"]);
  }
} else {
  run("git", ["commit", "-q", "-m", message]);
}

const newHead = run("git", ["rev-parse", "HEAD"]).stdout.trim();
function cleanupLeftovers() {
  const tagRefs = run("git", ["for-each-ref", "--format=%(refname)", "refs/tags"])
    .stdout.split(/\r?\n/).filter(Boolean);
  for (const ref of tagRefs) {
    const taggedCommit = run("git", ["rev-parse", `${ref}^{commit}`]).stdout.trim();
    if (taggedCommit !== newHead) run("git", ["update-ref", "-d", ref]);
  }
  const originalRefs = run("git", ["for-each-ref", "--format=%(refname)", "refs/original"])
    .stdout.split(/\r?\n/).filter(Boolean);
  for (const ref of originalRefs) run("git", ["update-ref", "-d", ref]);
  const backupRefs = run("git", ["for-each-ref", "--format=%(refname)"])
    .stdout.split(/\r?\n/).filter((ref) => /^refs\/(?:heads|remotes)\/backup(?:\/|$)/i.test(ref));
  for (const ref of backupRefs) run("git", ["update-ref", "-d", ref]);
}

try {
  cleanupLeftovers();
  run(npmCommand, ["run", "verify"], {
    env: { NIMPACE_REQUIRE_SINGLE_ROOT: "1", NIMPACE_EXPECT_HEAD: newHead },
  });
  const verifiedMain = run("git", ["rev-parse", "main"]).stdout.trim();
  if (verifiedMain !== newHead) throw new Error("main changed after verification; refusing to push an unverified commit.");
  run("git", ["push", "--force-with-lease", "origin", `${newHead}:refs/heads/main`]);
} finally {
  try { cleanupLeftovers(); } catch { /* Best-effort cleanup after a failed verification or lease. */ }
  run("git", ["update-ref", "-d", "refs/original/refs/heads/main"], { allowFailure: true });
  run("git", ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  run("git", ["gc", "--prune=now", "--quiet"]);
}
console.log(JSON.stringify({ ok: true, pushed: true, branch: "main", history: "single-root", commit: newHead }, null, 2));
