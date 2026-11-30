import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("project-level blocks share one fix task per cause, and resolving it resumes the dependents", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "project-fix-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "project-fix-" + randomUUID(), name: "Synthetic project fix", description: "Fix", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic project fix", autonomy: 2 } });
  const blockRun = async (reason: string) => {
    const run = await api.createWorkflowRun({ projectName: "Synthetic project fix", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
      task: "Inspect " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
    const claim = await api.claimNextWorkflowTask({ runId: run.runId, projectRootUri: root, workerId: "synthetic-worker" });
    assert.ok(claim);
    await api.startWorkflowTask({ taskId: claim.taskId, runId: claim.runId, workerId: claim.workerId!, fencingToken: claim.fencingToken });
    await api.blockWorkflowTask({ taskId: claim.taskId, runId: claim.runId, agentId: claim.agentId, workerId: claim.workerId!, fencingToken: claim.fencingToken,
      summary: reason, reason, artifact: { outcome: "blocked", blockedReason: reason } });
    return run.runId;
  };

  const first = await blockRun(`Repair commits are not enabled for run ${randomUUID()}; enable repair commits in project.yaml.`);
  const second = await blockRun(`Repair commits are not enabled for run ${randomUUID()}; enable repair commits in project.yaml.`);
  const other = await blockRun("Admission preflight found 1 setup gap: No execution.environments profile.");
  const item = await blockRun("Verification command failed: npm test (exit code 1)");

  const mine = (await api.listProjectFixTasks()).filter(task => task.projectRootUri === root);
  assert.equal(mine.length, 2, "one task per project-level cause; the item-level block gets none");
  const repair = mine.find(task => /Repair commits/u.test(task.cause))!;
  assert.equal(repair.occurrences, 2);
  assert.deepEqual(repair.dependents.map(dependent => dependent.runId).sort(), [first, second].sort());
  assert.match(repair.fix, /project upgrade --project/u);
  assert.ok(!mine.some(task => task.dependents.some(dependent => dependent.runId === item)));

  assert.equal(await api.dismissFailedWorkflowRun({ runId: second, actor: "owner", reason: "synthetic" }), true);
  const resumed: string[] = [];
  const result = await api.resolveProjectFixTask({ taskId: repair.id, actor: "owner", note: "enabled repair commits" }, async runId => { resumed.push(runId); return "requeued 1 task(s)"; });
  assert.deepEqual(resumed, [first], "a dismissed dependent is not resumed");
  assert.deepEqual(result.resumed, [{ runId: first, outcome: "requeued 1 task(s)" }]);
  assert.equal(result.skipped.length, 1);
  const after = (await api.listProjectFixTasks({ status: "all" })).filter(task => task.projectRootUri === root);
  assert.equal(after.find(task => task.id === repair.id)!.status, "resolved");
  assert.ok(after.find(task => task.id === repair.id)!.dependents.find(dependent => dependent.runId === first)!.resumedAt);
  assert.equal(after.find(task => task.dependents.some(dependent => dependent.runId === other))!.status, "open");

  // Resolving again resumes nothing twice; a new block with the same cause opens a fresh task.
  assert.deepEqual((await api.resolveProjectFixTask({ taskId: repair.id, actor: "owner" }, async () => "unexpected")).resumed, []);
  const third = await blockRun(`Repair commits are not enabled for run ${randomUUID()}; enable repair commits in project.yaml.`);
  const reopened = (await api.listProjectFixTasks()).filter(task => task.projectRootUri === root && /Repair commits/u.test(task.cause));
  assert.equal(reopened.length, 1);
  assert.notEqual(reopened[0]!.id, repair.id);
  assert.deepEqual(reopened[0]!.dependents.map(dependent => dependent.runId), [third]);
});
