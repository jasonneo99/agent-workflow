import assert from "node:assert/strict";
import test from "node:test";
import { acceptanceDigest } from "./acceptance.js";
import { admitReplayRecovery } from "./replay-recovery.js";
import { workflowSchema } from "../../agent-registry/src/schemas.js";

// A requeue of a requeue: the run being recovered holds a planning checkpoint
// that an earlier recovery preserved from its own source run.
const contract = {
  version: 1, contractId: "contract", projectId: "project", sourcePaths: ["src/main.js"], originRunId: "origin",
  taskHash: "d".repeat(64), subjectHash: "a".repeat(64),
  deliverables: [{ id: "delivery", description: "Synthetic delivery", requiredGates: ["implementation"], status: "pending", receipts: {}, gaps: [] }]
};
const original = { summary: "Retained planning observation", plan: ["Inspect the bounded source"], actionResults: [] };
const preserved = {
  ...original, checkpointPreservedFromRunId: "first-run", checkpointPreservedFromTaskId: "first-task",
  checkpointEvidence: { mode: "historical-only", sourceArtifactHash: acceptanceDigest(original),
    sourceSubjectHash: contract.subjectHash, freshAcceptanceRequired: true }
};
const workflow = workflowSchema.parse({
  id: "ancestry-fixture", name: "Synthetic recovery", description: "Bounded source recovery", lead: "implementation-agent",
  execution: { kind: "source-change" },
  stages: [
    { id: "plan", agent: "implementation-agent", goal: "Plan only", pattern: { type: "planner" }, output: "plan" },
    { id: "repair", agent: "implementation-agent", goal: "Repair synthetic source", output: "candidate" }
  ]
});
const client = {
  query: async (sql: string) => {
    if (sql.includes('as "sourceEffects"')) return { rows: [{ taskId: "second-task", stageId: "plan", artifact: preserved, sourceEffects: false }] };
    if (sql.includes("recoveryEvidence")) return { rows: [{ artifact: original, currentContract: contract, sourceContract: contract }] };
    if (sql.includes("stage_checkpoint_preserved")) return { rows: [{ metadata: {
      sourceRunId: "first-run", sourceTaskId: "first-task", stageId: "plan", actionResolvedCheckpoint: false } }] };
    if (sql.includes("stage_completed")) return { rows: [{ metadata: original }] };
    throw new Error("Unexpected query: " + sql);
  }
} as unknown as Parameters<typeof admitReplayRecovery>[0];
const input = {
  sourceRunId: "second-run", task: "Repair a bounded synthetic source function", workflow, preserveCompletedCheckpoints: true,
  evaluationMetadata: { executionPipeline: { required: true, sourceChanges: true, isolation: "worktree" } }
};

test("a requeue of a requeue validates preserved ancestry through the receipt chain", async () => {
  const checked: string[] = [];
  const admitted = await admitReplayRecovery(client, { ...input, verifyChain: async runId => { checked.push(runId); return { valid: true }; } });
  assert.equal(admitted.preserveCompletedCheckpoints, true);
  assert.deepEqual(checked, ["first-run"]);
});

test("preserved ancestry is still refused without a verifier or with a broken chain", async () => {
  await assert.rejects(admitReplayRecovery(client, input), /ancestry validation/);
  await assert.rejects(admitReplayRecovery(client, { ...input, verifyChain: async () => ({ valid: false }) }), /receipt chain is invalid/);
  const tampered = { ...client, query: async (sql: string) => sql.includes('as "sourceEffects"')
    ? { rows: [{ taskId: "second-task", stageId: "plan", artifact: { ...preserved, plan: ["Altered"] }, sourceEffects: false }] }
    : client.query(sql) } as typeof client;
  await assert.rejects(admitReplayRecovery(tampered, { ...input, verifyChain: async () => ({ valid: true }) }), /attestation or receipt chain is invalid/);
});
