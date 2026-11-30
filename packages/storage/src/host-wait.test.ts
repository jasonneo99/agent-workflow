import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("host waits are bounded", () => {
  assert.equal(api.hostWaitDelaySeconds(0), 60);
  assert.equal(api.hostWaitDelaySeconds(api.HOST_WAIT_SCHEDULE_SECONDS.length - 1), 1800);
  assert.equal(api.hostWaitDelaySeconds(api.HOST_WAIT_SCHEDULE_SECONDS.length), null);
  assert.equal(api.HOST_WAIT_SCHEDULE_SECONDS.reduce((total, value) => total + value, 0) < 6 * 3600, true);
});

test("a task waiting on its host is requeued with backoff and alerts once per host", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-wait-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(async c => {
    await c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing");
  });
  const workflowId = "host-wait-" + randomUUID();
  const workflow = workflowSchema.parse({ id: workflowId, name: "Synthetic host wait", description: "Bounded host wait", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflowId, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic host wait", autonomy: 2 } });
  const run = await api.createWorkflowRun({ projectName: "Synthetic host wait", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Inspect while the host is unavailable", autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
  const host = "synthetic-host-" + randomUUID();
  const claimAndStart = async () => {
    const claim = await api.claimNextWorkflowTask({ runId: run.runId, projectRootUri: root, workerId: "synthetic-worker" });
    assert.ok(claim);
    await api.startWorkflowTask({ taskId: claim.taskId, runId: claim.runId, workerId: claim.workerId!, fencingToken: claim.fencingToken });
    return claim;
  };
  const defer = async (claim: Awaited<ReturnType<typeof claimAndStart>>) => api.deferWorkflowTaskForHost({ taskId: claim.taskId, runId: claim.runId,
    workerId: claim.workerId!, fencingToken: claim.fencingToken, issue: "docker-unreachable", reason: "failed to connect to the docker API", host });

  const first = await claimAndStart();
  const waited = await defer(first);
  assert.deepEqual(waited, { deferred: true, attempt: 1, delaySeconds: 60, alerted: true });
  const task = await withClient(async c => (await c.query("select status, worker_id, available_at > now() + interval '50 seconds' later from workflow_tasks where id=$1", [first.taskId])).rows[0]);
  assert.deepEqual(task, { status: "queued", worker_id: null, later: true });
  assert.equal(await api.claimNextWorkflowTask({ runId: run.runId, projectRootUri: root, workerId: "synthetic-worker" }), null, "not runnable before its backoff");
  // A stale claim cannot defer the task again.
  assert.equal(await defer(first), null);

  // Fixture clock: make the synthetic task runnable now.
  await withClient(c => c.query("update workflow_tasks set available_at=now() where id=$1", [first.taskId]));
  const second = await claimAndStart();
  assert.deepEqual(await defer(second), { deferred: true, attempt: 2, delaySeconds: 120, alerted: false });
  const receipts = await withClient(async c => (await c.query(
    "select action_type, metadata->>'level' level from action_receipts where run_id=$1 and action_type in ('stage_waiting_on_host','host_readiness_alert') order by created_at, id", [run.runId])).rows);
  assert.deepEqual(receipts.map(row => row.action_type), ["stage_waiting_on_host", "host_readiness_alert", "stage_waiting_on_host"]);
  assert.ok(receipts.every(row => row.level === "host"));
  const runRow = await withClient(async c => (await c.query("select lease_owner from workflow_runs where id=$1", [run.runId])).rows[0]);
  assert.equal(runRow.lease_owner, null);
});

test("enqueue rejects a prepared source run with every project setup gap in one message", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "admission-enqueue-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workflow = workflowSchema.parse({ id: "admission-" + randomUUID(), name: "Synthetic source change", description: "Source change", lead: "implementation-agent",
    execution: { kind: "source-change" }, stages: [{ id: "implement", agent: "implementation-agent", goal: "Implement", output: "change", pattern: { type: "executor" } }] });
  await withClient(async c => {
    for (const id of ["implementation-agent", "test-engineer", "workflow-orchestrator", "auto-test-runner"]) await c.query("insert into agents(id,display_name,category,source_path,definition) values($1,$1,'test','synthetic','{}') on conflict(id) do nothing", [id]);
    await c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]);
  });
  const config = projectConfigSchema.parse({ project: { name: "Synthetic admission", autonomy: 2 }, execution: { pipeline: { required: true } },
    actions: { allowed_commands: ["npm test"], allowed_write_paths: ["src"] } });
  await assert.rejects(api.createWorkflowRun({ admissionPreflight: true, projectName: "Synthetic admission", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Change source in an unconfigured project", autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) }),
  (error: Error) => error.name === "AdmissionPreflightError"
    && /^Admission preflight found 3 setup gaps for Synthetic admission:/u.test(error.message)
    && /Repair commits are not enabled/u.test(error.message) && /No execution\.environments profile/u.test(error.message) && /project upgrade --project/u.test(error.message));
  const created = await withClient(async c => Number((await c.query("select count(*)::int n from workflow_runs r join projects p on p.id=r.project_id where p.root_uri=$1", [root])).rows[0].n));
  assert.equal(created, 0, "a rejected item creates no run");
  // Recovery and other internal callers keep their own admission rules.
  const internal = await api.createWorkflowRun({ projectName: "Synthetic admission", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Internal caller without the user-item preflight", autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
  assert.ok(internal.runId);
});
