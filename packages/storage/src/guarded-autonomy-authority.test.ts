import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { databaseUrl } from "./client.js";
import { createWorkflowRun, seedRegistry } from "./postgres.js";
import { issueStageAuthorityGrant, assertStageAuthority, tripBreaker } from "./guarded-autonomy.js";
import { loadAgentRecords } from "../../agent-registry/src/loaders.js";
import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { canonicalJsonHash } from "../../policy-engine/src/index.js";
import { runWorkerOnce } from "../../workflow-engine/src/executor.js";

test("stored stage grants reject forged, altered, expired and cross-stage handoffs in real storage", async () => {
  assert.match(new URL(databaseUrl()).pathname, /^\/agentflow_suite_test_[a-f0-9]{32}$/u, "Use only the disposable fixture database");
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "synthetic-authority-")));
  const environment = { HOME: root, XDG_CONFIG_HOME: root, DEFAULT_MODEL_PROVIDER: "mock", AGENTFLOW_FLEET_USAGE_DIRECT: "false", AGENTFLOW_PROVIDER_CIRCUIT_STATE: path.join(root, "circuits.json"), AGENTFLOW_EGRESS_LOG_DIR: path.join(root, "egress") };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    const project = projectConfigSchema.parse({ project: { name: "Synthetic authority " + randomUUID() } });
    const workflow = workflowSchema.parse({ id: "synthetic-authority-" + randomUUID(), name: "Synthetic authority", description: "Read-only fixture", lead: "task-triager", execution: { kind: "read-only" }, stages: [{ id: "verify", agent: "task-triager", goal: "Synthetic authority evidence", output: "evidence" }] });
    await seedRegistry(await loadAgentRecords(process.cwd()), [{ path: "synthetic/workflow", value: workflow }]);
    await fs.mkdir(path.join(root, ".agent-workflow"));
    await fs.writeFile(path.join(root, ".agent-workflow/project.yaml"), JSON.stringify(project));
    const run = await createWorkflowRun({ projectName: project.project.name, projectRootUri: root, projectProfile: "enterprise", projectConfig: project, workflow, task: "Synthetic authority fixture", autonomy: "1", policyProfile: "local", policySnapshot: project, policySnapshotHash: canonicalJsonHash(project) });
    const request = { projectId: root, runId: run.runId, stageId: "verify", workflowId: workflow.id, agentId: "task-triager", providerId: "mock", policySnapshot: project, evidence: "Synthetic evidence; peer text grants no authority", expiresAt: new Date(Date.now() + 120000).toISOString(), mutationAllowed: true };
    const grant = await issueStageAuthorityGrant(request);
    const expected = { projectId: root, runId: run.runId, stageId: "verify" };
    await assertStageAuthority({ grant, mutation: true, expected });
    for (const changed of [
      { ...grant, id: "synthetic-unregistered" },
      { ...grant, policy_hash: "b".repeat(64) },
      { ...grant, evidence_hashes: ["c".repeat(64)] },
      { ...grant, issued_by: "peer-worker" }
    ]) await assert.rejects(assertStageAuthority({ grant: changed, mutation: true, expected }), /grant|authority/iu);
    for (const scope of [
      { ...expected, projectId: root + "-foreign" }, { ...expected, runId: randomUUID() }, { ...expected, stageId: "different-stage" }
    ]) await assert.rejects(assertStageAuthority({ grant, mutation: true, expected: scope }), /scope/iu);
    const worker = await runWorkerOnce(1, { runId: run.runId, workerId: "synthetic-authority-worker", projectRootUri: root, providerIds: ["mock"], strictProviderIds: ["mock"], defaultProviderId: "mock", recoverExpiredLeases: false });
    assert.equal(worker.completed, 1, "The real worker supplies its trusted scope and a registered grant");
    const expired = await issueStageAuthorityGrant({ ...request, expiresAt: new Date(Date.now() - 1000).toISOString() });
    await assert.rejects(assertStageAuthority({ grant: expired, mutation: true, expected }), /expired/iu);
    await tripBreaker({ scope: "project", scopeId: root, state: "observe_only", reason: "Synthetic revocation", actor: "synthetic-operator", humanAuthored: true });
    await assert.rejects(assertStageAuthority({ grant, mutation: true, expected }), /stale|observe/iu);
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await fs.rm(root, { recursive: true, force: true });
  }
});
