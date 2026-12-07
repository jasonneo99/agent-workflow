import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

type Variant = "all-four" | "no-requeue" | "has-output" | "not-verification" | "no-later-completion";

test("withdrawal closes an expired verification command claim only under all four conditions", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "abandoned-claims-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "abandoned-" + randomUUID(), name: "Synthetic abandoned", description: "Abandon", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "repair", agent: "implementation-agent", goal: "Repair", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic abandoned", autonomy: 2 } });

  const blockedRunWithClaims = async (variant: Variant) => {
    const run = await api.createWorkflowRun({ projectName: "Synthetic abandoned", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
      task: "Repair " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64), requester: "scheduler", requesterChannel: "cli" });
    const claim = await api.claimNextWorkflowTask({ runId: run.runId, projectRootUri: root, workerId: "synthetic-worker" });
    assert.ok(claim);
    await api.startWorkflowTask({ taskId: claim.taskId, runId: claim.runId, workerId: claim.workerId!, fencingToken: claim.fencingToken });
    await api.blockWorkflowTask({ taskId: claim.taskId, runId: claim.runId, agentId: claim.agentId, workerId: claim.workerId!, fencingToken: claim.fencingToken,
      summary: "Synthetic block", reason: "Synthetic block", artifact: { outcome: "blocked" } });
    const abandonedKey = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    await withClient(async c => {
      // Fixture: the policy declares `npm run test` as a verification command.
      await c.query(`update workflow_runs set policy_snapshot=jsonb_set(coalesce(policy_snapshot,'{}'::jsonb),'{execution}',$2::jsonb) where id=$1`, [run.runId,
        JSON.stringify({ environments: { profiles: { node: { verification: [{ format: "node-test", commands: ["npm run test"] }] } } } })]);
      const command = variant === "not-verification" ? "npm run lint" : "npm run test";
      await c.query(`insert into side_effect_receipts(project_id,idempotency_key,operation,target,receipt,status,claim_token,claim_expires_at,created_at)
        values($1,$2,'local_command',$3,'{}','pending',gen_random_uuid(),now()-interval '1 hour',now()-interval '2 hours')`, [run.runId, abandonedKey, command]);
      if (variant !== "no-requeue") await c.query(`insert into action_receipts(run_id,agent_id,action_type,target,summary,created_at)
        values($1,'workflow-orchestrator','expired_worker_lease_requeued',$2,'Synthetic lease expiry',now()-interval '110 minutes')`, [run.runId, run.runId]);
      if (variant === "has-output") await c.query(`insert into artifacts(run_id,kind,uri,content) values($1,'command_output',$2,'{}')`,
        [run.runId, `db://workflow_runs/${run.runId}/command_output/${abandonedKey}`]);
      if (variant !== "no-later-completion") await c.query(`insert into side_effect_receipts(project_id,idempotency_key,operation,target,receipt,status,created_at)
        values($1,$2,'local_command',$3,'{"exitCode":1}','completed',now()-interval '100 minutes')`, [run.runId, randomUUID().replaceAll("-", ""), command]);
    });
    return { runId: run.runId, abandonedKey };
  };
  const status = async (runId: string, key: string) => withClient(async c => (await c.query(
    "select status, receipt from side_effect_receipts where project_id=$1 and idempotency_key=$2", [runId, key])).rows[0]);

  const ok = await blockedRunWithClaims("all-four");
  await api.withdrawRunAsOperator({ runId: ok.runId, actor: "owner", instruction: "Obsolete; cleared for a fresh canary." });
  const closed = await status(ok.runId, ok.abandonedKey);
  assert.equal(closed.status, "abandoned");
  assert.equal(closed.receipt.outcomeKnown, false, "never reported as success or no effect");
  assert.ok(closed.receipt.supersededBy);
  assert.equal(await withClient(async c => (await c.query("select count(*)::int n from action_receipts where run_id=$1 and action_type='expired_command_claim_abandoned'", [ok.runId])).rows[0].n), 1);

  for (const variant of ["no-requeue", "has-output", "not-verification", "no-later-completion"] as const) {
    const refused = await blockedRunWithClaims(variant);
    await assert.rejects(api.withdrawRunAsOperator({ runId: refused.runId, actor: "owner", instruction: "synthetic" }), /reconcile active work and unresolved effects/u, variant);
    assert.equal((await status(refused.runId, refused.abandonedKey)).status, "pending", `${variant}: the claim is left as it was`);
  }
});
