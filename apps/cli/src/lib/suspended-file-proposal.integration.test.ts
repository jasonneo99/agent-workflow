import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { loadAgentRecords } from "../../../../packages/agent-registry/src/loaders.js";
import { projectConfigSchema, workflowSchema } from "../../../../packages/agent-registry/src/schemas.js";
import { canonicalJsonHash } from "../../../../packages/policy-engine/src/index.js";
import * as storage from "../../../../packages/storage/src/postgres.js";
import { runWorkerOnce } from "../../../../packages/workflow-engine/src/executor.js";
import { executeApprovedAction, loadApprovedFileWrite } from "./builders-shared.js";

test("real worker suspended patch survives approval without a completed stage output", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/agentflow_suite_test_[a-f0-9]{32}$/u);
  const root = process.cwd(), projectRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "suspended-proposal-")));
  const originalFetch = globalThis.fetch;
  const settings = { DEFAULT_MODEL_PROVIDER: "local", LOCAL_MODEL_BASE_URL: "https://synthetic.invalid/v1",
    LOCAL_MODEL_NAME: "synthetic-model", LOCAL_MODEL_FAST: "synthetic-model", LOCAL_MODEL_STANDARD: "synthetic-model", LOCAL_MODEL_REASONING: "synthetic-model",
    AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST: JSON.stringify([{ provider: "local", baseURL: "https://synthetic.invalid/v1", models: ["synthetic-model"] }]),
    AGENTFLOW_STAGE_MODEL_CALL_LIMIT: "1", AGENTFLOW_FALLBACK_PROVIDER: "", AGENTFLOW_PROVIDER_FALLBACK_POLICY: JSON.stringify({ chains: {}, maxRetries: 0 }),
    AGENTFLOW_EGRESS_LOG_DIR: path.join(projectRoot, "egress"), AGENTFLOW_FLEET_USAGE_LEDGER: path.join(projectRoot, "usage.jsonl"),
    AGENTFLOW_PROVIDER_CIRCUIT_STATE: path.join(projectRoot, "circuits.json") };
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  const expectedHash = createHash("sha256").update("old\n").digest("hex"), patch = "@@ -1 +1 @@\n-old\n+new\n";
  let runId: string | undefined, calls = 0;
  globalThis.fetch = async input => {
    assert.equal(String(input), "https://synthetic.invalid/v1/chat/completions"); calls++;
    return new Response(JSON.stringify({ id: "scripted-response", choices: [{ message: { content: JSON.stringify({
      outcome: "completed", summary: "Proposed the exact synthetic patch; approval and execution remain pending.", findings: ["Synthetic proposal only"], nextAction: "Await exact approval",
      requestedCommands: [], requestedFileReads: [], requestedFileSearches: [], requestedFileWrites: [{ path: "source.txt", patch, expectedHash, content: null }]
    }) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { headers: { "content-type": "application/json" } });
  };
  try {
    await fs.mkdir(path.join(projectRoot, ".agent-workflow")); await fs.writeFile(path.join(projectRoot, "source.txt"), "old\n");
    const project = projectConfigSchema.parse({ project: { name: "Synthetic pending proposal", autonomy: 1 },
      actions: { allowed_commands: [], blocked_commands: ["*"], allowed_write_paths: ["source.txt"], auto_approve_max_risk: "none" },
      policies: { require_approval_for_external_actions: true } });
    await fs.writeFile(path.join(projectRoot, ".agent-workflow/project.yaml"), JSON.stringify(project));
    const workflow = workflowSchema.parse({ id: "synthetic-pending-patch", name: "Pending patch", description: "Synthetic controlled proposal", lead: "implementation-agent",
      execution: { kind: "source-change" }, stages: [{ id: "implement", agent: "implementation-agent", goal: "Propose one patch only", pattern: { type: "single-shot", promotion_gate: "evaluation" } }] });
    await storage.seedRegistry(await loadAgentRecords(root), [{ path: "synthetic:pending-patch", value: workflow }]);
    const run = await storage.createWorkflowRun({ projectName: project.project.name, projectRootUri: projectRoot, projectProfile: "enterprise", projectConfig: project, workflow,
      task: "Propose the exact synthetic source correction; no effect before approval.", autonomy: "1", policyProfile: "local", policySnapshot: project,
      policySnapshotHash: canonicalJsonHash(project), providerOverride: "local", modelTierOverride: "fast" });
    runId = run.runId;
    await runWorkerOnce(1, { runId, projectRootUri: projectRoot, workerId: "scripted-proposal-worker", workerPlatform: process.platform,
      recoverExpiredLeases: false, providerIds: ["local"], strictProviderIds: ["local"], defaultProviderId: "local" });
    assert.equal(calls, 1); assert.equal(await fs.readFile(path.join(projectRoot, "source.txt"), "utf8"), "old\n");
    assert.equal((await storage.listArtifacts({ runId, kind: "stage_output" })).length, 0);
    const approvals = await storage.listActionApprovals({ runId, limit: 10 });
    assert.equal(approvals.length, 1); assert.equal(approvals[0].status, "pending");
    const selected = await loadApprovedFileWrite(approvals[0]);
    assert.equal(selected.payload, patch); assert.equal(selected.expectedHash, expectedHash);
    await storage.decideActionApproval({ approvalId: approvals[0].id, decision: "approved", actor: "synthetic-operator", actorRole: "operator", note: "Synthetic exact approval; no external authority." });
    const execution = await executeApprovedAction({ rootDir: root } as never, { approvalId: approvals[0].id, actor: "synthetic-operator", actorRole: "operator" });
    assert.equal(execution.ok, true, JSON.stringify(execution)); assert.equal(await fs.readFile(path.join(projectRoot, "source.txt"), "utf8"), "new\n");
    const replay = await executeApprovedAction({ rootDir: root } as never, { approvalId: approvals[0].id, actor: "synthetic-operator", actorRole: "operator" });
    assert.equal(replay.ok, true); assert.equal((await storage.listArtifacts({ runId, kind: "file_write" })).length, 1);
    assert.equal((await storage.verifyRunReceiptChain(runId)).valid, true); assert.equal(calls, 1);
  } finally {
    if (runId) await storage.cancelWorkflowRun(runId);
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await fs.rm(projectRoot, { recursive: true, force: true });
  }
});
