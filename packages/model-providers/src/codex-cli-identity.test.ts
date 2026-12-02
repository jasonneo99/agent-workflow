import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadedRuntimeIdentity, verifyCodexCodingPath } from "./codex-cli-identity.js";
import { qualifiedCodexCliVersion } from "./codex-cli-permissions.js";

async function fakeBinary(): Promise<{ directory: string; binary: string }> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-identity-"));
  const binary = path.join(directory, "fake-codex");
  await fs.writeFile(binary, "#!/bin/sh\n", { mode: 0o755 });
  return { directory, binary };
}

test("loaded identity is stable, hashed and path-free", () => {
  const first = loadedRuntimeIdentity();
  assert.equal(first.processId, process.pid);
  assert.match(first.codexPathHash, /^[a-f0-9]{64}$/u);
  assert.deepEqual(loadedRuntimeIdentity(), first);
  assert.equal(JSON.stringify(first).includes("packages/"), false);
});

test("selected qualified path reports ready without exposing the executable path", async () => {
  const { directory, binary } = await fakeBinary();
  try {
    const report = await verifyCodexCodingPath({
      env: { CODEX_CLI_BIN: binary, DEFAULT_MODEL_PROVIDER: "codex-cli" },
      runVersion: async () => `codex-cli ${qualifiedCodexCliVersion}\n`
    });
    assert.equal(report.selected, true);
    assert.equal(report.qualified, true);
    assert.equal(report.problem, undefined);
    assert.equal(report.binaryName, "fake-codex");
    assert.equal(JSON.stringify(report).includes(directory), false);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("unqualified version, unselected provider and missing binary all fail closed", async () => {
  const { directory, binary } = await fakeBinary();
  try {
    const old = await verifyCodexCodingPath({
      env: { CODEX_CLI_BIN: binary, DEFAULT_MODEL_PROVIDER: "codex-cli" }, runVersion: async () => "codex-cli 0.1.0"
    });
    assert.equal(old.qualified, false);
    assert.match(old.problem ?? "", /qualified version/u);

    const other = await verifyCodexCodingPath({
      env: { CODEX_CLI_BIN: binary, DEFAULT_MODEL_PROVIDER: "mock" }, runVersion: async () => `codex-cli ${qualifiedCodexCliVersion}`
    });
    assert.equal(other.qualified, true);
    assert.equal(other.selected, false);
    assert.match(other.problem ?? "", /not the selected provider/u);

    const missing = await verifyCodexCodingPath({ env: { CODEX_CLI_BIN: path.join(directory, "absent"), DEFAULT_MODEL_PROVIDER: "codex-cli" } });
    assert.equal(missing.binaryFound, false);
    assert.match(missing.problem ?? "", /not found/u);

    const broken = await verifyCodexCodingPath({
      env: { CODEX_CLI_BIN: binary, DEFAULT_MODEL_PROVIDER: "codex-cli" }, runVersion: async () => { throw new Error("boom"); }
    });
    assert.equal(broken.qualified, false);
    assert.match(broken.problem ?? "", /could not be read/u);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
