import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("an approved but unexecuted approval behind a parked stage is listed; executed or pending ones are not", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "awaiting-execution-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "awaiting-" + randomUUID(), name: "Synthetic awaiting", description: "Await", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "implement", agent: "implementation-agent", goal: "Implement", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic awaiting", autonomy: 2 } });
  const run = await api.createWorkflowRun({ projectName: "Synthetic awaiting", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Implement " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
  const approval = async (status: string, executed: boolean) => withClient(async c => {
    const task = (await c.query("select id::text from workflow_tasks where run_id=$1 limit 1", [run.runId])).rows[0].id as string;
    // Fixture: park the stage the way an approval wait does.
    await c.query("update workflow_tasks set status='queued', available_at='infinity' where id=$1", [task]);
    await c.query("update workflow_runs set status='running' where id=$1", [run.runId]);
    return (await c.query(`insert into action_approvals(run_id,task_id,stage_id,agent_id,action_type,target,status,rationale,idempotency_key,decided_by,decided_at,executed_at)
      values($1,$2,'implement','implementation-agent','project_policy_change','actions.allowed_commands:npm test',$3,'synthetic',$4,'owner',now()-interval '3 hours',$5) returning id::text`,
      [run.runId, task, status, randomUUID(), executed ? new Date() : null])).rows[0].id as string;
  });
  const waiting = await approval("approved", false);
  const executed = await approval("executed", true);
  const pending = await approval("pending", false);
  const listed = (await api.listApprovedAwaitingExecution({ olderThanHours: 1 })).filter(item => item.runId === run.runId).map(item => item.approvalId);
  assert.deepEqual(listed, [waiting]);
  assert.ok(!listed.includes(executed) && !listed.includes(pending));
  assert.deepEqual((await api.listApprovedAwaitingExecution({ olderThanHours: 5 })).filter(item => item.runId === run.runId), [], "younger than the threshold");
});
