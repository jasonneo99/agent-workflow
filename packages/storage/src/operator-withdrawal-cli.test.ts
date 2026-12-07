import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("Partner-managed runs refuse generic dismiss and close through operator withdrawal with history kept", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "operator-withdrawal-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "withdrawal-" + randomUUID(), name: "Synthetic withdrawal", description: "Withdraw", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic withdrawal", autonomy: 2 } });
  const blockedRun = async () => {
    const run = await api.createWorkflowRun({ projectName: "Synthetic withdrawal", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
      task: "Inspect " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64), requester: "scheduler", requesterChannel: "cli" });
    const claim = await api.claimNextWorkflowTask({ runId: run.runId, projectRootUri: root, workerId: "synthetic-worker" });
    assert.ok(claim);
    await api.startWorkflowTask({ taskId: claim.taskId, runId: claim.runId, workerId: claim.workerId!, fencingToken: claim.fencingToken });
    await api.blockWorkflowTask({ taskId: claim.taskId, runId: claim.runId, agentId: claim.agentId, workerId: claim.workerId!, fencingToken: claim.fencingToken,
      summary: "Synthetic block", reason: "Synthetic block", artifact: { outcome: "blocked" } });
    return run;
  };
  const managed = await blockedRun();
  const plain = await blockedRun();
  // Fixture: mark the first run as Queue Partner repair-managed.
  await withClient(async c => {
    const row = (await c.query("select project_id::text project, coalesce(run_set_id::text, '') family from workflow_runs where id=$1", [managed.runId])).rows[0];
    if (!row.family) await c.query("update workflow_runs set run_set_id=gen_random_uuid() where id=$1", [managed.runId]);
    const family = (await c.query("select run_set_id::text family from workflow_runs where id=$1", [managed.runId])).rows[0].family;
    await c.query("insert into artifacts(run_id,kind,uri,content) values($1,'queue_partner_repair_management',$2,$3)", [managed.runId, `db://workflow_runs/${managed.runId}/partner-management`,
      JSON.stringify({ manager: "queue-partner", enabled: true, projectId: row.project, sourceRunId: managed.runId, familyId: `${row.project}:${family}` })]);
  });

  assert.equal(await api.runIsPartnerManaged(managed.runId), true);
  assert.equal(await api.runIsPartnerManaged(plain.runId), false);
  await assert.rejects(api.dismissFailedWorkflowRun({ runId: managed.runId, actor: "owner", reason: "synthetic" }), (error: Error) => error instanceof api.PartnerManagedRunRecoveryError);

  const uri = await api.withdrawRunAsOperator({ runId: managed.runId, actor: "owner", instruction: "Obsolete; cleared for a fresh canary." });
  assert.equal(uri, `db://workflow_runs/${managed.runId}/operator_withdrawal`);
  const after = await withClient(async c => (await c.query(
    "select status, (select count(*)::int from action_receipts where run_id=$1 and action_type='workflow_run_withdrawn') withdrawn from workflow_runs where id=$1", [managed.runId])).rows[0]);
  assert.deepEqual(after, { status: "blocked", withdrawn: 1 }, "history and status are kept; the run leaves queue views");
  assert.equal(await api.withdrawRunAsOperator({ runId: managed.runId, actor: "owner", instruction: "again" }), uri, "repeating is idempotent");
  const intents = await withClient(async c => (await c.query("select count(*)::int n from work_intents where owner=$1 and expires_at>clock_timestamp()", [`cli-withdrawal:${managed.runId}`])).rows[0].n);
  assert.equal(intents, 0, "the withdrawal intent is released");
});
