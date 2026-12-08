import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { ENVIRONMENT_COMMAND, planRunEnvironment } from "./index.js";
import { assertExcludedSourceCoverage } from "./source-coverage.js";

async function fixture(kind: "container" | "native", extensions: string[]) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "source-coverage-test-")));
  await fs.mkdir(path.join(cwd, "scripts")); await fs.mkdir(path.join(cwd, "src"));
  await fs.writeFile(path.join(cwd, "scripts", "launcher.mjs"), "export const launch = () => 1;\n");
  await fs.writeFile(path.join(cwd, "scripts", "launcher.d.mts"), "export declare const launch: () => number;\n");
  await fs.writeFile(path.join(cwd, "src", "launcher.test.ts"), 'import { launch } from "../scripts/launcher.mjs";\nvoid launch;\n');
  await fs.writeFile(path.join(cwd, "src", "logo.png"), "synthetic");
  const profile = kind === "container"
    ? { platform: "linux/amd64", image: `node@sha256:${"a".repeat(64)}` }
    : { kind: "native", platform: `${process.platform}/${process.arch === "x64" ? "amd64" : process.arch}` };
  const project = projectConfigSchema.parse({ project: { name: "synthetic-project" }, execution: { environments: {
    profiles: { test: { ...profile, source_paths: ["scripts", "src"], dependency_paths: [], source_extensions: extensions,
      readiness: [{ argv: ["node", "--version"] }], verification: [] } }, default_profile: "test"
  } }, actions: { allowed_commands: [ENVIRONMENT_COMMAND, "node --version"], command_timeout_ms: 30_000 } });
  return { cwd, project, cleanup: () => fs.rm(cwd, { recursive: true, force: true }) };
}

test("a container profile that drops a tracked type declaration fails preparation with the extension to add", async () => {
  const f = await fixture("container", [".ts", ".mjs"]); try {
    await assert.rejects(planRunEnvironment({ ...f, context: { runId: "coverage-1" } }),
      /drops tracked source that its code needs: scripts\/launcher\.d\.mts\. Add \.mts to source_extensions/u);
  } finally { await f.cleanup(); }
});

test("admitted declarations reach the snapshot and harmless exclusions are recorded, not refused", async () => {
  const f = await fixture("container", [".ts", ".mjs", ".mts"]); try {
    const plan = await planRunEnvironment({ ...f, context: { runId: "coverage-2" } });
    assert.ok(plan.sourceFiles.some(file => file.path === "scripts/launcher.d.mts"));
    assert.deepEqual(plan.excludedSourceFiles, { count: 1, sample: ["src/logo.png"] });
  } finally { await f.cleanup(); }
});

test("a native profile records exclusions without refusing, because it runs in the checkout", async () => {
  const f = await fixture("native", [".ts", ".mjs"]); try {
    const plan = await planRunEnvironment({ ...f, context: { runId: "coverage-3" } });
    assert.deepEqual(plan.excludedSourceFiles?.sample, ["scripts/launcher.d.mts", "src/logo.png"]);
  } finally { await f.cleanup(); }
});

test("kept code importing an excluded code module is refused; asset imports are not", () => {
  const kept = [{ path: "src/app.ts", body: Buffer.from('import { helper } from "./helper.cjs";\nimport icon from "./icon.svg";\nconst lazy = () => import("./lazy");\n') }];
  assert.throws(() => assertExcludedSourceCoverage({ profile: "web", kept, excluded: ["src/helper.cjs", "src/icon.svg"] }),
    /src\/helper\.cjs\. Add \.cjs to source_extensions/u);
  assert.throws(() => assertExcludedSourceCoverage({ profile: "web", kept, excluded: ["src/lazy.cts"] }), /src\/lazy\.cts/u);
  assert.doesNotThrow(() => assertExcludedSourceCoverage({ profile: "web", kept, excluded: ["src/icon.svg", "docs/notes.rst"] }));
});
