import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("holds that clear on their own are recognized; everything else is not", () => {
  assert.deepEqual(api.retryableHold("Work intent conflicts with active owner run-source:abc:def."), { kind: "work-intent", subject: "run-source:abc:def" });
  assert.deepEqual(api.retryableHold("Canonical source changed since this run was prepared: src/a.ts"), { kind: "source-drift", subject: "src/a.ts" });
  assert.deepEqual(api.retryableHold("fatal: Unable to create '/repo/.git/index.lock': File exists."), { kind: "lock-hold", subject: "lock" });
  assert.deepEqual(api.retryableHold("canceling statement due to lock timeout"), { kind: "lock-hold", subject: "lock" });
  assert.equal(api.retryableHold("Verification command failed: npm test"), null);
  assert.equal(api.RETRY_LIMITS["source-drift"], 0, "a pinned workspace cannot be fixed by retrying");
  assert.match(api.exhaustedHoldMessage("source-drift", "src/a.ts", 0, "run-1"), /replay-run run-1/u);
  assert.match(api.exhaustedHoldMessage("work-intent", "owner-x", 3, "run-1"), /owner-x still held .* after 3 automatic retries.*intent release/u);
});

test("work-intent holds retry after the holder expires, a bounded number of times, then block with the action", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "task-retry-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "task-retry-" + randomUUID(), name: "Synthetic retry", description: "Retry", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic retry", autonomy: 2 } });
  const run = await api.createWorkflowRun({ projectName: "Synthetic retry", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Inspect while another owner holds the scope", autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
  const holder = "synthetic-holder-" + randomUUID();
  await api.acquireWorkIntent({ projectId: run.projectId, owner: holder, objective: "Synthetic holder", fileScopes: ["src"], ttlSeconds: 300 });
  const claimAndStart = async () => {
    await withClient(c => c.query("update workflow_tasks set available_at=now() where run_id=$1", [run.runId]));
    const claim = await api.claimNextWorkflowTask({ runId: run.runId, projectRootUri: root, workerId: "synthetic-worker" });
    assert.ok(claim);
    await api.startWorkflowTask({ taskId: claim.taskId, runId: claim.runId, workerId: claim.workerId!, fencingToken: claim.fencingToken });
    return claim;
  };
  const reason = `Work intent conflicts with active owner ${holder}.`;
  const hold = (claim: Awaited<ReturnType<typeof claimAndStart>>) => api.blockOrDeferWorkflowTask({ taskId: claim.taskId, runId: claim.runId, agentId: claim.agentId,
    workerId: claim.workerId!, fencingToken: claim.fencingToken, summary: reason, reason, artifact: { phase: "runtime-preparation", outcome: "blocked", blockedReason: reason } });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const outcome = await hold(await claimAndStart());
    assert.equal(outcome.deferred, true);
    assert.ok(outcome.deferred && outcome.attempt === attempt && outcome.delaySeconds >= 290 && outcome.delaySeconds <= 310, JSON.stringify(outcome));
  }
  const exhausted = await hold(await claimAndStart());
  assert.deepEqual(exhausted, { deferred: false, kind: "work-intent" });
  const task = await withClient(async c => (await c.query("select status from workflow_tasks where run_id=$1", [run.runId])).rows[0]);
  assert.equal(task.status, "blocked");
  const block = await withClient(async c => (await c.query(
    "select summary from action_receipts where run_id=$1 and action_type='stage_blocked' order by created_at desc limit 1", [run.runId])).rows[0]);
  assert.match(block.summary, /still held the project scope after 3 automatic retries/u);
  const retries = await withClient(async c => (await c.query(
    "select count(*)::int n from action_receipts where run_id=$1 and action_type='stage_retry_scheduled'", [run.runId])).rows[0].n);
  assert.equal(retries, 3);
});
