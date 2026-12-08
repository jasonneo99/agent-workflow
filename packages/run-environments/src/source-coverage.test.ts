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

async function testLoadFixture(extraSourcePaths: string[]) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "source-coverage-test-")));
  await fs.mkdir(path.join(cwd, "roles", "backup", "files"), { recursive: true }); await fs.mkdir(path.join(cwd, "tests"));
  await fs.writeFile(path.join(cwd, "roles", "backup", "files", "run-backup"), "#!/bin/sh\necho synthetic\n");
  await fs.writeFile(path.join(cwd, "roles", "backup", "files", "unit.timer"), "[Timer]\n");
  await fs.writeFile(path.join(cwd, "tests", "test_backup.py"),
    'from pathlib import Path\nSCRIPT = Path(__file__).parents[1] / "roles/backup/files/run-backup"\n# mentions roles/backup/files/unit.timer only in prose\n');
  const project = projectConfigSchema.parse({ project: { name: "synthetic-project" }, execution: { environments: {
    profiles: { test: { platform: "linux/amd64", image: `python@sha256:${"b".repeat(64)}`, source_paths: ["roles", "tests", ...extraSourcePaths],
      dependency_paths: [], source_extensions: [".py"], readiness: [{ argv: ["python3", "--version"] }], verification: [] } }, default_profile: "test"
  } }, actions: { allowed_commands: [ENVIRONMENT_COMMAND, "python3 --version"], command_timeout_ms: 30_000 } });
  return { cwd, project, cleanup: () => fs.rm(cwd, { recursive: true, force: true }) };
}

test("a container profile that drops a file its tests load by literal path fails preparation naming the file and the fix", async () => {
  const f = await testLoadFixture([]); try {
    await assert.rejects(planRunEnvironment({ ...f, context: { runId: "coverage-4" } }),
      /drops tracked files that its tests load by path: roles\/backup\/files\/run-backup \(loaded by tests\/test_backup\.py\)\. List each path in this profile's source_paths\./u);
  } finally { await f.cleanup(); }
});

test("listing a test-loaded file explicitly keeps it and removes it from the recorded exclusions", async () => {
  const f = await testLoadFixture(["roles/backup/files/run-backup"]); try {
    const plan = await planRunEnvironment({ ...f, context: { runId: "coverage-5" } });
    assert.ok(plan.sourceFiles.some(file => file.path === "roles/backup/files/run-backup"));
    assert.deepEqual(plan.excludedSourceFiles, { count: 1, sample: ["roles/backup/files/unit.timer"] });
  } finally { await f.cleanup(); }
});

test("only exact quoted paths in test files count; prose, non-test files and computed paths do not refuse", () => {
  const excluded = ["roles/x/files/tool", "docs/guide.rst"];
  assert.doesNotThrow(() => assertExcludedSourceCoverage({ profile: "py", excluded, kept: [
    { path: "tests/test_docs.py", body: Buffer.from('# see roles/x/files/tool\nPath("roles") / "x" / "files" / "tool"\n') },
    { path: "scripts/build.py", body: Buffer.from('open("roles/x/files/tool")\n') }
  ] }));
  assert.throws(() => assertExcludedSourceCoverage({ profile: "py", excluded, kept: [
    { path: "src/guide.spec.ts", body: Buffer.from("readFileSync('./docs/guide.rst')\n") }
  ] }), /docs\/guide\.rst \(loaded by src\/guide\.spec\.ts\)\. List each path in this profile's source_paths, or add \.rst to its source_extensions\./u);
});
