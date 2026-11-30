import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("a recurring batch pauses after two consecutive failed days until it succeeds or is resumed", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recurring-batch-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "recurring-" + randomUUID(), name: "Synthetic recurring review", description: "Review", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic recurring", autonomy: 2 } });
  const create = (guarded = true, requester = "scheduler") => api.createWorkflowRun({ recurringBatchGuard: guarded, projectName: "Synthetic recurring", projectRootUri: root, projectProfile: "test",
    projectConfig: config, workflow, task: "Daily review " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64),
    requester, requesterChannel: "cli" });
  // Fixture clock and outcomes: one run on each of the previous two days, ended as given.
  const backdate = (runId: string, daysAgo: number, status: string) => withClient(c => c.query(
    "update workflow_runs set started_at=date_trunc('day',now())-($2::int*interval '1 day')+interval '2 hours', status=$3 where id=$1", [runId, daysAgo, status]));

  const first = await create();
  await backdate(first.runId, 2, "failed");
  const second = await create();
  await backdate(second.runId, 1, "completed");
  assert.ok((await create()).runId, "a success on one of the days keeps the batch running");
  await backdate(second.runId, 1, "blocked");
  const today = await create(false);
  await withClient(c => c.query("update workflow_runs set status='failed' where id=$1", [today.runId]));
  await assert.rejects(create(), (error: Error) => error.name === "RecurringBatchPausedError" && /failed or blocked on each of the last 2 days/u.test(error.message)
    && /recurring-batch resume --project/u.test(error.message));
  assert.ok((await create(true, "someone-else")).runId, "another requester's items are a different batch");
  assert.ok((await create(false)).runId, "callers without the guard are unaffected");

  const resumed = await api.resumeRecurringBatch({ projectRootUri: root, workflowId: workflow.id, requester: "scheduler", requesterChannel: "cli", actor: "owner" });
  assert.ok(resumed.runId);
  assert.ok((await create()).runId, "a resumed batch queues again");
});

test("an identical recurring item is not queued while an earlier one is still failing or blocked", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recurring-dedupe-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "recurring-dedupe-" + randomUUID(), name: "Synthetic recurring dedupe", description: "Review", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic dedupe", autonomy: 2 } });
  const create = (task: string, guarded = true, requester = "scheduler") => api.createWorkflowRun({ recurringBatchGuard: guarded, projectName: "Synthetic dedupe", projectRootUri: root, projectProfile: "test",
    projectConfig: config, workflow, task, autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64), requester, requesterChannel: "cli" });
  const setStatus = (runId: string, status: string) => withClient(c => c.query("update workflow_runs set status=$2 where id=$1", [runId, status]));

  const first = await create("Check  the nightly report");
  await setStatus(first.runId, "blocked");
  await assert.rejects(create("check the nightly report "), (error: Error & { runId?: string }) => error.name === "RecurringBatchDuplicateError"
    && error.runId === first.runId && /still blocked/u.test(error.message) && /agentflow -- dismiss/u.test(error.message));
  assert.ok((await create("Check the weekly report")).runId, "a different task is a different item");
  assert.ok((await create("Check the nightly report", true, "someone-else")).runId, "another requester's batch is separate");
  assert.ok((await create("Check the nightly report", false)).runId, "callers without the guard are unaffected");
  await setStatus(first.runId, "failed");
  await assert.rejects(create("Check the nightly report"), /still failed/u);
  assert.equal(await api.dismissFailedWorkflowRun({ runId: first.runId, actor: "owner", reason: "synthetic" }), true);
  assert.ok((await create("Check the nightly report")).runId, "a dismissed item no longer holds the batch");
});
