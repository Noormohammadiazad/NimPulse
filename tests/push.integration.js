import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await mkdtemp(path.join(tmpdir(), "nimpulse-push-integration-"));
const source = path.join(temporary, "source");
const remote = path.join(temporary, "remote.git");
const expectedIdentity = "Noormohammadiazad <Noormohammadiazad@users.noreply.github.com>";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? source,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message || result.stderr || result.stdout || `${command} failed`);
  }
  return result.stdout.trim();
}

try {
  await mkdir(path.join(source, "scripts"), { recursive: true });
  await writeFile(path.join(source, "package.json"), JSON.stringify({
    name: "nimpulse-push-integration",
    type: "module",
    scripts: {
      verify: "node -e \"console.log('local integration verify')\"",
    },
  }, null, 2));
  await writeFile(path.join(source, "README.md"), "# Local push integration\n");

  run("git", ["init", "-b", "main", source], { cwd: temporary });
  run("git", ["init", "--bare", remote], { cwd: temporary });
  run("git", ["remote", "add", "origin", remote]);

  const pushEnvironment = { NIMPACE_PROJECT_ROOT: source };
  run(process.execPath, [path.join(projectRoot, "scripts", "push.js")], { env: pushEnvironment });
  await writeFile(path.join(source, "note.txt"), "second state\n");
  run(process.execPath, [path.join(projectRoot, "scripts", "push.js")], { env: pushEnvironment });
  run("git", ["checkout", "-q", "-b", "feature/test"]);
  await writeFile(path.join(source, "note.txt"), "third state\n");
  run(process.execPath, [path.join(projectRoot, "scripts", "push.js")], { env: pushEnvironment });

  assert.equal(run("git", ["--git-dir", remote, "rev-list", "--count", "main"]), "1");
  assert.equal(run("git", ["--git-dir", remote, "log", "main", "--format=%an <%ae> | %cn <%ce>"]), `${expectedIdentity} | ${expectedIdentity}`);
  assert.doesNotMatch(run("git", ["--git-dir", remote, "log", "main", "--format=%B"]), /claude|anthropic|co-authored|signed-off|generated with/i);
  assert.equal(run("git", ["status", "--porcelain"]), "");
  assert.doesNotMatch(run("git", ["for-each-ref", "--format=%(refname)"]), /refs\/original\/|backup/i);

  const deployed = run("git", ["--git-dir", remote, "show", "main:note.txt"]);
  assert.equal(deployed, "third state");
  assert.equal(run("git", ["branch", "--show-current"]), "main");

  console.log(JSON.stringify({
    ok: true,
    pushes: 3,
    commitsOnRemote: 1,
    identity: expectedIdentity,
  }, null, 2));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
