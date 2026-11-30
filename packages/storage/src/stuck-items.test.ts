import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";
import { classifyBlockLevel, listStuckItems, summarizeStuckItems } from "./stuck-items.js";

test("blocks are labelled host, project or item level", () => {
  assert.equal(classifyBlockLevel("Environment image build failed: failed to connect to the docker API"), "host");
  assert.equal(classifyBlockLevel("anything", ["stage_waiting_on_host"]), "host");
  assert.equal(classifyBlockLevel("Provider service is unavailable."), "host");
  assert.equal(classifyBlockLevel("Admission preflight found 2 setup gaps for X"), "project");
  assert.equal(classifyBlockLevel("Repair commits are not enabled by the owning project's exact capability."), "project");
  assert.equal(classifyBlockLevel("Verification command failed: npm test", ["project_test_suite_repair_needed"]), "project");
  assert.equal(classifyBlockLevel("Verification command failed: npm test (exit code 1)"), "item");
  assert.equal(classifyBlockLevel(null), "item");
});

test("the sweeper lists only old blocked or failed items nothing else will move, and changes nothing", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "stuck-items-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "stuck-" + randomUUID(), name: "Synthetic stuck", description: "Stuck", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic stuck", autonomy: 2 } });
  const create = async (reason: string, hoursAgo: number, status = "blocked") => {
    const run = await api.createWorkflowRun({ projectName: "Synthetic stuck", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
      task: "Stuck " + randomUUID(), autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
    await api.recordRunAction({ runId: run.runId, agentId: "implementation-agent", actionType: status === "blocked" ? "stage_blocked" : "stage_failed", target: "inspect",
      summary: reason, artifactKind: "stage_outcome", artifactContent: { reason } });
    // Fixture clock and lifecycle: an old terminal outcome.
    await withClient(c => c.query("update workflow_runs set status=$2, finished_at=now()-($3::int*interval '1 hour'), updated_at=now()-($3::int*interval '1 hour') where id=$1", [run.runId, status, hoursAgo]));
    return run.runId;
  };
  const host = await create("Environment image build failed: failed to connect to the docker API", 100);
  const project = await create("Admission preflight found 3 setup gaps for Synthetic stuck", 90, "failed");
  const item = await create("Verification command failed: npm test (exit code 1)", 80);
  await create("Recent block", 10);
  const dismissed = await create("Dismissed block", 100, "failed");
  await api.recordRunAction({ runId: dismissed, agentId: "workflow-orchestrator", actionType: "failed_run_dismissed", target: dismissed, summary: "Dismissed", artifactKind: "dismissal", artifactContent: {} });
  const retried = await create("Superseded by a later attempt", 100);
  const later = await create("Later attempt", 75);
  await withClient(c => c.query("update workflow_runs set run_set_id=(select run_set_id from workflow_runs where id=$1), started_at=now() where id=$2", [retried, later]));

  const before = await withClient(async c => (await c.query("select r.id, r.status, r.updated_at from workflow_runs r join projects p on p.id=r.project_id where p.root_uri=$1 order by r.id", [root])).rows);
  const items = await listStuckItems({ projectRootUri: root });
  assert.deepEqual(items.map(entry => [entry.runId, entry.level]), [[host, "host"], [project, "project"], [item, "item"], [later, "item"]]);
  assert.ok(items.every(entry => entry.ageHours >= 72 && entry.nextStep.length > 0));
  assert.match(items[0]!.nextStep, /Fix the host problem/u);
  assert.match(items[1]!.nextStep, /project upgrade --project/u);
  assert.match(items[3]!.nextStep, /\/run\?id=/u);
  assert.deepEqual(summarizeStuckItems(items), { total: 4, host: 1, project: 1, item: 2 });
  assert.deepEqual(await withClient(async c => (await c.query("select r.id, r.status, r.updated_at from workflow_runs r join projects p on p.id=r.project_id where p.root_uri=$1 order by r.id", [root])).rows), before, "read-only");
});
