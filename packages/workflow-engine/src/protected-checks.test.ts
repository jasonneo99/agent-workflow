import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureProtectedChecks, assertProtectedChecks, protectedCheckEvidenceMatches } from "./protected-checks.js";
import { acceptanceDigest, acceptanceProposal, enrollAcceptanceContract } from "../../storage/src/acceptance.js";
import { repairRevisionRequirementsDigest } from "../../storage/src/repaired-revision.js";
import { acceptanceContractShapeError } from "../../model-providers/src/acceptance-schema.js";
import type { StructuredAcceptanceContract } from "../../model-providers/src/types.js";

test("protected checks retain exact bytes and modes across mutable candidate changes", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "protected-checks-")));
  try {
    const check = path.join(root, "check.py");
    await fs.writeFile(check, "assert True\n", { mode: 0o600 });
    const binding = await captureProtectedChecks(root, ["check.py"]);
    await fs.writeFile(path.join(root, "candidate.ts"), "changed candidate\n");
    await assertProtectedChecks(root, binding);
    await fs.writeFile(check, "pass\n");
    await assert.rejects(assertProtectedChecks(root, binding), /Protected/);
    await fs.writeFile(check, "assert True\n");
    await fs.chmod(check, 0o700);
    await assert.rejects(assertProtectedChecks(root, binding), /Protected/);
    await fs.chmod(check, 0o600);
    await assertProtectedChecks(root, binding);
    await fs.unlink(check);
    await assert.rejects(assertProtectedChecks(root, binding));
    await fs.symlink("candidate.ts", check);
    await assert.rejects(assertProtectedChecks(root, binding), /symlink/);
    for (const paths of [[], ["../check.py"], ["/check.py"], ["check.py", "check.py"], ["checks\\check.py"]]) {
      await assert.rejects(captureProtectedChecks(root, paths), /Invalid/);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("provider claims cannot replace checks or reuse incomplete command observations", async () => {
  const protectedChecks = { paths: ["check.py"], subjectHash: "a".repeat(64) };
  const contract: StructuredAcceptanceContract = {
    version: 1, contractId: "contract", projectId: "project", originRunId: "run",
    taskHash: acceptanceDigest("original task"), subjectHash: "b".repeat(64), protectedChecks,
    deliverables: [{ id: "behavior", description: "original behavior",
      requiredGates: ["implementation", "verification", "packaging", "supervision"],
      status: "pending", receipts: {}, gaps: [] }]
  };
  const altered = { ...contract, protectedChecks: { ...protectedChecks, subjectHash: "c".repeat(64) } };
  assert.equal(acceptanceProposal(contract, altered), null);
  assert.equal(acceptanceProposal(contract, { ...contract, protectedChecks: undefined }), null);
  assert.notEqual(repairRevisionRequirementsDigest(contract), repairRevisionRequirementsDigest(altered));
  const transport = { ...contract, deliverables: contract.deliverables.map(d => ({ ...d,
    receipts: { implementation: [], verification: [], packaging: [], supervision: [] } })) };
  assert.equal(acceptanceContractShapeError(transport, contract), null);
  assert.notEqual(acceptanceContractShapeError({ ...transport, protectedChecks: altered.protectedChecks }, contract), null);
  const evidence = { protectedCheckPaths: ["check.py"], protectedChecksBefore: protectedChecks.subjectHash,
    protectedChecksAfter: protectedChecks.subjectHash };
  assert.equal(protectedCheckEvidenceMatches(protectedChecks, evidence), true);
  for (const key of Object.keys(evidence)) {
    const missing: Record<string, unknown> = { ...evidence }; delete missing[key];
    assert.equal(protectedCheckEvidenceMatches(protectedChecks, missing), false);
  }
  assert.equal(protectedCheckEvidenceMatches(protectedChecks, { ...evidence, protectedChecksAfter: null }), false);
  let writes = 0;
  const client = { query: async (sql: string) => {
    if (sql.includes("for update")) return { rows: [{ projectId: "project", task: "original task", started: false, metadata: {} }] };
    if (sql.includes("select p.root_uri")) return { rows: [] };
    writes++; return { rows: [] };
  } };
  await assert.rejects(enrollAcceptanceContract(client as never, "run", contract), /root unavailable/);
  assert.equal(writes, 0);
});
