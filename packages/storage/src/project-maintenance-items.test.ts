import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { projectConfigSchema, workflowSchema } from "../../agent-registry/src/schemas.js";
import { withClient } from "./client.js";
import * as api from "./postgres.js";

test("a project gets one test-suite repair item per failure set", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "suite-repair-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withClient(c => c.query("insert into agents(id,display_name,category,source_path,definition) values('implementation-agent','Synthetic implementer','test','synthetic','{}'),('workflow-orchestrator','Synthetic orchestrator','test','synthetic','{}') on conflict(id) do nothing"));
  const workflow = workflowSchema.parse({ id: "suite-repair-" + randomUUID(), name: "Synthetic suite", description: "Suite", lead: "implementation-agent",
    execution: { kind: "read-only" }, stages: [{ id: "inspect", agent: "implementation-agent", goal: "Inspect", output: "evidence" }] });
  await withClient(c => c.query("insert into workflows(id,name,source_path,definition) values($1,$2,'synthetic',$3)", [workflow.id, workflow.name, JSON.stringify(workflow)]));
  const config = projectConfigSchema.parse({ project: { name: "Synthetic suite", autonomy: 2 } });
  const create = () => api.createWorkflowRun({ projectName: "Synthetic suite", projectRootUri: root, projectProfile: "test", projectConfig: config, workflow,
    task: "Item with a pre-existing failure", autonomy: "2", policyProfile: "local", policySnapshot: config, policySnapshotHash: "0".repeat(64) });
  const [first, second] = [await create(), await create()];
  const record = (runId: string, fingerprint: string) => api.recordProjectTestSuiteRepairNeeded({ runId, agentId: "implementation-agent", command: "npm test", fingerprint, failures: ["b", "a"] });
  const results = await Promise.all([record(first.runId, "f1"), record(second.runId, "f1")]);
  assert.deepEqual(results.sort(), [false, true], "concurrent items create exactly one");
  assert.equal(await record(second.runId, "f1"), false);
  assert.equal(await record(second.runId, "f2"), true, "a different failure set is its own item");
  const rows = await withClient(async c => (await c.query(
    "select r.target, r.metadata->>'level' level, r.metadata->'failures' failures from action_receipts r join workflow_runs w on w.id=r.run_id join projects p on p.id=w.project_id where p.root_uri=$1 and r.action_type='project_test_suite_repair_needed' order by r.target", [root])).rows);
  assert.deepEqual(rows, [{ target: "f1", level: "project", failures: ["a", "b"] }, { target: "f2", level: "project", failures: ["a", "b"] }]);
});
