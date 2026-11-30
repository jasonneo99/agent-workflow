import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import { DEADLOCK_DETECTED, isDeadlockError, withDeadlockRetry } from "./deadlock-retry.js";
import * as api from "./postgres.js";

const assertIsolatedDatabase = () => withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));

test("only SQLSTATE 40P01 is retried, and only once", async () => {
  assert.equal(isDeadlockError({ code: DEADLOCK_DETECTED }), true);
  assert.equal(isDeadlockError({ code: "40001" }), false);
  let calls = 0;
  await assert.rejects(withDeadlockRetry(async () => { calls += 1; throw Object.assign(Error("deadlock detected"), { code: DEADLOCK_DETECTED }); }, { delayMs: 0 }), /deadlock/u);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(withDeadlockRetry(async () => { calls += 1; throw Object.assign(Error("other"), { code: "23505" }); }, { delayMs: 0 }), /other/u);
  assert.equal(calls, 1);
});

test("two transactions that lock rows in opposite order both finish after one deadlock retry", async () => {
  await assertIsolatedDatabase();
  const table = "deadlock_probe_" + randomUUID().replace(/-/gu, "");
  await withClient(c => c.query(`create table ${table}(id int primary key, v int not null default 0); insert into ${table}(id) values (1),(2)`));
  let arrived = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const attempts = { a: 0, b: 0 };
  const transfer = (key: "a" | "b", first: number, second: number) => withDeadlockRetry(() => withClient(async c => {
    const attempt = ++attempts[key];
    await c.query("begin");
    try {
      await c.query(`select v from ${table} where id=$1 for update`, [first]);
      if (attempt === 1) { arrived += 1; if (arrived === 2) release(); await barrier; }
      await c.query(`update ${table} set v=v+1 where id=$1`, [second]);
      await c.query(`update ${table} set v=v+1 where id=$1`, [first]);
      await c.query("commit");
    } catch (error) { await c.query("rollback"); throw error; }
  }), { delayMs: 10 });
  await Promise.all([transfer("a", 1, 2), transfer("b", 2, 1)]);
  assert.equal(attempts.a + attempts.b, 3, "exactly one side was aborted and retried");
  const rows = await withClient(async c => (await c.query(`select id, v from ${table} order by id`)).rows);
  assert.deepEqual(rows, [{ id: 1, v: 2 }, { id: 2, v: 2 }], "both transactions committed once");
  await withClient(c => c.query(`drop table ${table}`));
});

test("stale-run reconciliation skips a run another transaction holds and reconciles it after release", async t => {
  await assertIsolatedDatabase();
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "reconcile-skip-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "reconcile-" + randomUUID(), name: "Synthetic reconcile", description: "Reconcile", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic reconcile", autonomy: 2 } });
  const run = await api.createWorkflowRun({ projectName: "Synthetic reconcile", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Reconcile " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
  // Fixture lifecycle: an interrupted worker left the parent running behind completed children.
  await withClient(c => c.query("update workflow_tasks set status='completed', finished_at=now() where run_id=$1", [run.runId]));
  await withClient(c => c.query("update workflow_runs set status='running' where id=$1", [run.runId]));

  let held!: () => void;
  const released = new Promise<void>(resolve => { held = resolve; });
  let locked!: () => void;
  const isLocked = new Promise<void>(resolve => { locked = resolve; });
  const holder = withClient(async c => {
    await c.query("begin");
    await c.query("select id from workflow_runs where id=$1 for update", [run.runId]);
    locked();
    await released;
    await c.query("rollback");
  });
  await isLocked;
  const started = Date.now();
  const skipped = await api.reconcileStaleTerminalWorkflowRuns({ execute: true, limit: 500, actor: "synthetic" });
  assert.deepEqual(skipped.reconciled.find(item => item.runId === run.runId), { runId: run.runId, status: "completed", updated: false });
  assert.ok(Date.now() - started < 5000, "a held run is skipped rather than waited on");
  held();
  await holder;
  const done = await api.reconcileStaleTerminalWorkflowRuns({ execute: true, limit: 500, actor: "synthetic" });
  assert.deepEqual(done.reconciled.find(item => item.runId === run.runId), { runId: run.runId, status: "completed", updated: true });
  assert.equal(await withClient(async c => (await c.query("select status from workflow_runs where id=$1", [run.runId])).rows[0].status), "completed");
});
