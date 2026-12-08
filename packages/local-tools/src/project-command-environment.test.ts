import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectCommandEnvironment } from "./project-command-environment.js";
import { executeAllowedCommand } from "./command-executor.js";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";

const secrets = ["DATABASE_URL", "TEST_DATABASE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SESSION_TOKEN",
  "SSH_AUTH_SOCK", "HTTPS_PROXY", "NODE_OPTIONS", "AGENTFLOW_FUTURE_SECRET"];

test("project command environment uses an explicit platform contract rather than a secret denylist", () => {
  const parent = { PATH: "/synthetic/bin", HOME: "/synthetic/home", LANG: "C", PYTHONPYCACHEPREFIX: "/synthetic/cache",
    ...Object.fromEntries(secrets.map(key => [key, "synthetic-sensitive-value"])) };
  assert.deepEqual(projectCommandEnvironment(parent, "linux"), {
    PATH: parent.PATH, HOME: parent.HOME, LANG: parent.LANG, PYTHONPYCACHEPREFIX: parent.PYTHONPYCACHEPREFIX
  });
  const windows = projectCommandEnvironment({ Path: "synthetic-path", systemroot: "synthetic-system", openai_api_key: "synthetic-secret" }, "win32");
  assert.deepEqual(windows, { PATH: "synthetic-path", SystemRoot: "synthetic-system" });
  assert.deepEqual(projectCommandEnvironment({}, "darwin"), {});
});

test("actual governed processes retain runtime essentials and receive no controller credentials", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "project-command-env-")));
  // NODE_OPTIONS is covered above; injecting malformed options would prevent
  // the process from reaching this probe on a regressed implementation.
  const names = secrets.filter(name => name !== "NODE_OPTIONS");
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = `synthetic-only-${name}`;
    await fs.writeFile(path.join(root, "probe.cjs"), `console.log(JSON.stringify({
      secrets: Object.fromEntries(${JSON.stringify(names)}.map(key => [key, process.env[key] !== undefined])),
      home: process.env.HOME === ${JSON.stringify(process.env.HOME)}, path: !!process.env.PATH,
      nodeTestContext: process.env.NODE_TEST_CONTEXT !== undefined
    }));\n`);
    for (const isolated of process.platform === "darwin" ? [false, true] : [false]) {
      const project = projectConfigSchema.parse({ project: { name: "Synthetic command environment" },
        actions: { allowed_commands: ["node probe.cjs"], isolate_command_writes: isolated } });
      const result = await executeAllowedCommand({ cwd: root, project, commandLine: "node probe.cjs" });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.timedOut, false);
      assert.deepEqual(JSON.parse(result.stdout), {
        secrets: Object.fromEntries(names.map(name => [name, false])), home: true, path: true, nodeTestContext: false
      });
    }
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
