import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// @ts-expect-error JavaScript release helper has no declaration file.
import { isIgnored, listBoundaryFiles, parseGitignore } from "../../../scripts/open-source-boundary-files.mjs";
// @ts-expect-error JavaScript release helper has no declaration file.
import { scanBoundaryFile } from "../../../scripts/open-source-boundary-rules.mjs";

type Listing = { source: "git" | "walk"; files: string[] };
const list = listBoundaryFiles as (root: string, options?: object) => Listing;
const machinePathFixture = ["", "Users", "private-owner", "project"].join("/");

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "boundary-files-"));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

test("outside git the boundary walk still finds and flags private-looking text", (t) => {
  const root = tree({ "docs/notes.md": `see ${machinePathFixture}\n`, "README.md": "portable\n" });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listing = list(root, { git: () => ({ status: 128, stdout: "", stderr: "fatal: not a git repository", missing: false }) });
  assert.equal(listing.source, "walk");
  assert.deepEqual(listing.files, ["README.md", "docs/notes.md"]);
  const violations = listing.files.flatMap((file) => scanBoundaryFile(file, fs.readFileSync(path.join(root, file))) as string[]);
  assert.equal(violations.length, 1);
  assert.match(violations[0]!, /docs\/notes\.md.*machine-specific user path|machine-specific user path/u);
});

test("the walk skips node_modules, .git and everything .gitignore excludes, and works without a git binary", (t) => {
  const root = tree({
    ".gitignore": "dist/\n*.log\n/.env\n!keep.log\n.agent-workflow/runtime/\ntemplates/**/learning/\n",
    "src/index.ts": "export {};\n",
    "node_modules/pkg/index.js": machinePathFixture,
    "dist/index.js": machinePathFixture,
    "src/dist/out.js": machinePathFixture,
    "debug.log": machinePathFixture,
    "keep.log": "kept\n",
    ".env": "SECRET=1\n",
    "nested/.env": "kept because the rule is anchored\n",
    ".agent-workflow/runtime/state.json": "{}",
    ".agent-workflow/project.yaml": "project: {}\n",
    "templates/project/.agent-workflow/learning/x.json": "{}",
    "plugins/p/.gitignore": "local-only.txt\n",
    "plugins/p/local-only.txt": machinePathFixture,
    "plugins/p/index.js": "export {};\n"
  });
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, ".git", "config"), machinePathFixture);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listing = list(root, { git: () => ({ status: null, stdout: "", stderr: "", missing: true }) });
  assert.equal(listing.source, "walk");
  assert.deepEqual(listing.files, [
    ".agent-workflow/project.yaml", ".gitignore", "keep.log", "nested/.env",
    "plugins/p/.gitignore", "plugins/p/index.js", "src/index.ts"
  ]);
});

test("inside a git checkout the listing is exactly git ls-files", (t) => {
  const root = tree({ "tracked.md": "tracked\n", "untracked.md": machinePathFixture });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "tracked.md"], { cwd: root });
  const listing = list(root);
  assert.equal(listing.source, "git");
  assert.deepEqual(listing.files, ["tracked.md"]);
});

test("a git failure inside a checkout is reported, not silently replaced by a walk", () => {
  assert.throws(() => list("/", { git: () => ({ status: 1, stdout: "", stderr: "fatal: unsafe repository", missing: false }) }), /git could not inspect/u);
});

test("gitignore rules: last match wins and directory-only rules ignore files of that name", () => {
  const rules = parseGitignore("build/\n*.tmp\n!important.tmp\n");
  assert.equal(isIgnored(rules, "a/build", true), true);
  assert.equal(isIgnored(rules, "a/build", false), false);
  assert.equal(isIgnored(rules, "x.tmp", false), true);
  assert.equal(isIgnored(rules, "important.tmp", false), false);
});
