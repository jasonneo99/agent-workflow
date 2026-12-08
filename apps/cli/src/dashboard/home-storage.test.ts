import assert from "node:assert/strict";
import test from "node:test";
import { createHomeStorageReader, workflowStorageIntervention } from "./home-storage.js";
import { buildHumanInterventionItems } from "./human-intervention.js";

const down = () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:15432"));

test("Home storage reads fall back to the last known value, then to empty, and say which", async () => {
  let clock = 0;
  const begin = createHomeStorageReader(() => new Date(Date.UTC(2026, 11, 8, 20, clock)));
  const first = begin();
  assert.deepEqual(await first.read("queue", async () => [{ runId: "a", runStatus: "blocked" }], []), [{ runId: "a", runStatus: "blocked" }]);
  assert.equal(first.state().unavailable, false);
  clock = 5;
  const second = begin();
  assert.deepEqual(await second.read("queue", down, []), [{ runId: "a", runStatus: "blocked" }], "the last blocked work stays visible");
  assert.deepEqual(second.state(), { unavailable: true, asOf: "2026-12-08T20:00:00.000Z", errors: ["connect ECONNREFUSED 127.0.0.1:15432"] });
  const third = begin();
  await third.read("queue", down, []);
  assert.deepEqual(await third.read("approvals", down, []), [], "a read with no earlier value is empty");
  assert.equal(third.state().asOf, null, "work is not 'as of' a time when part of it was never read");
});

test("unreadable workflow storage adds a Home item beside the services warning", () => {
  assert.equal(workflowStorageIntervention(undefined), null);
  assert.equal(workflowStorageIntervention({ unavailable: false, asOf: null, errors: [] }), null);
  const items = buildHumanInterventionItems({ pendingApprovals: [], approvedExecutableApprovals: [], workerStatus: "running", supervisorStatus: "running", mcpStatus: "ok",
    queue: [{ runId: "a", runStatus: "blocked", task: "Fix", blockedReason: "Needs review" }], missingServices: ["Postgres + pgvector"],
    workflowStorage: { unavailable: true, asOf: "2026-12-08T20:00:00.000Z", errors: ["connect ECONNREFUSED"] } });
  const titles = items.map(item => item.title);
  assert.ok(titles.includes("Workflow state unavailable") && titles.includes("Restore required services") && titles.includes("Resolve blocked workflow"));
  assert.match(items.find(item => item.id === "runtime:workflow-state")!.detail, /as of 2026-12-08T20:00:00.000Z/u);
});
