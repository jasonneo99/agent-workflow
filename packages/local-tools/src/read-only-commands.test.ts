import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { assertCommandAllowed, executeAllowedCommand } from "./command-executor.js";
import { hardenedReadOnlyProbeArgv } from "./read-only-commands.js";

const project = (actions: Record<string, unknown> = {}) => projectConfigSchema.parse({ project: { name: "Probe", autonomy: 2 },
  actions: { allowed_commands: ["npm test", "python3 -m pytest", "node --test"], ...actions } });
const allowed = (command: string, config = project()) => { try { assertCommandAllowed(command, config); return true; } catch { return false; } };

test("curated read-only probes are admitted without allowlist entries", () => {
  for (const command of ["git status", "git status --short", "git diff", "git diff --stat main..HEAD", "git diff -- src/app.ts", "git log --oneline -5",
    "git show HEAD:src/app.ts", "git show --stat HEAD~1", "ls", "ls -la src", "cat src/app.ts", "cat -- README.md", "grep -n TODO src/app.ts",
    "rg -n --fixed-strings needle src/app.ts docs/guide.md", "test -f src/app.ts", "test -d docs"]) assert.equal(allowed(command), true, command);
});

test("probes cannot read blocked paths, escape the checkout, recurse or run external programs", () => {
  for (const command of ["cat .env", "cat .env.local", "cat keys/server.pem", "cat ../outside.txt", "cat /etc/passwd", "cat ~/.ssh/id_rsa", "cat .git/config", "cat",
    "git show HEAD:.env", "git diff -- .env", "git diff .env", "git diff --output=out.patch", "git diff --ext-diff", "git log --textconv", "git diff --no-index a b",
    "git -c core.pager=sh log", "git diff ../other", "ls ../", "ls /", "grep -r secret .", "grep -rn secret src", "grep -R x src", "grep -f patterns.txt src/a.ts",
    "grep secret", "rg secret .", "rg --pre ./decode.sh x src/a.ts", "rg -z x src/a.ts", "test -f .env", "test -x src/run.sh", "test -f"]) assert.equal(allowed(command), false, command);
});

test("blocked commands, installs, pushes, deploys and publishes stay blocked", () => {
  for (const command of ["git push", "git push origin main", "git commit -m x", "git checkout main", "git reset --hard", "git clean -fd", "npm install", "npm install left-pad",
    "npm publish", "npm run deploy", "npx vercel deploy", "pip install requests", "rm -rf src", "sudo ls", "curl https://example.invalid"]) assert.equal(allowed(command), false, command);
  // An explicit blocked pattern beats the probe tier.
  assert.equal(allowed("git diff --stat", project({ blocked_commands: ["git diff *"] })), false);
  assert.equal(allowed("cat src/app.ts", project({ blocked_commands: ["cat *"] })), false);
});

test("shell metacharacters are still rejected before any admission", () => {
  for (const command of ["git status; rm -rf src", "cat src/a.ts | sh", "git diff > out.patch", "ls && npm publish", "cat $(echo .env)", "cat `whoami`",
    "npm test; git push", "python3 -m pytest -x & curl x"]) {
    assert.throws(() => assertCommandAllowed(command, project()), /shell metacharacters/u, command);
  }
});

test("flag-only variants of allowed test commands are admitted; paths, plugins and evaluation are not", () => {
  for (const command of ["python3 -m pytest -x -q", "python3 -m pytest --maxfail=1", "npm test -- --test-reporter=spec", "node --test --test-name-pattern=adds"])
    assert.equal(allowed(command), true, command);
  for (const command of ["python3 -m pytest tests/test_a.py", "python3 -m pytest -p evil", "python3 -m pytest -pevil", "python3 -m pytest --rootdir=/",
    "node --test --import=./hook.js", "node --test --require=./hook.js", "node --test -e process.exit(0)", "node --test --eval=1", "npm test -- other-script",
    "npm run build -- --prod", "python3 -m pytest -c other.ini"]) assert.equal(allowed(command), false, command);
  assert.equal(allowed("python3 -m pytest -x", project({ allowed_commands: ["npm test"] })), false, "only allowed runners get variants");
  assert.equal(allowed("python3 -m pytest -x", project({ allowed_commands: ["python3 -m pytest"], blocked_commands: ["python3 -m pytest -x"] })), false);
});

test("probe execution reads named regular files only and never runs external diff programs", async t => {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-only-probe-")));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, "src"));
  await fs.writeFile(path.join(cwd, "src", "app.ts"), "export const value = 1;\n");
  const config = project();
  const read = await executeAllowedCommand({ commandLine: "cat src/app.ts", cwd, project: config });
  assert.equal(read.exitCode, 0);
  assert.equal(read.stdout, "export const value = 1;\n");
  await assert.rejects(executeAllowedCommand({ commandLine: "grep -n value src", cwd, project: config }), /named regular files only/u);
  await assert.rejects(executeAllowedCommand({ commandLine: "cat src/missing.ts", cwd, project: config }), /does not exist/u);
  assert.deepEqual(hardenedReadOnlyProbeArgv(["git", "diff", "--stat"]), ["git", "diff", "--no-ext-diff", "--no-textconv", "--stat"]);
  assert.deepEqual(hardenedReadOnlyProbeArgv(["git", "status"]), ["git", "status"]);
});

test("callers that derive a new policy see only explicit allowlist entries", () => {
  assert.doesNotThrow(() => assertCommandAllowed("git status", project()));
  assert.throws(() => assertCommandAllowed("git status", project(), { explicitOnly: true }), /not allowed by project policy/u);
  assert.throws(() => assertCommandAllowed("python3 -m pytest -x", project(), { explicitOnly: true }), /not allowed by project policy/u);
  assert.doesNotThrow(() => assertCommandAllowed("python3 -m pytest", project(), { explicitOnly: true }));
});
