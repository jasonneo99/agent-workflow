import test from "node:test";
import assert from "node:assert/strict";
import { loadGraphPendingApprovals } from "./graph-approvals.js";
import { renderGraphPendingApprovalsHtml } from "./pages/workflow-graph/view.js";

test("queries only selected unique runs, preserves zero, and keeps failed counts unknown", async () => {
  const calls: unknown[] = [];
  const rows = await loadGraphPendingApprovals(["zero", "pending", "failed", "invalid", "zero"], async input => {
    calls.push(input);
    if (input.runId === "failed") throw new Error("private database detail");
    return input.runId === "zero" ? 0 : input.runId === "pending" ? 2 : -1;
  });
  assert.deepEqual(calls, ["zero", "pending", "failed", "invalid"].map(runId => ({runId, status: "pending"})));
  assert.deepEqual(rows, [{runId:"zero",count:0},{runId:"pending",count:2},{runId:"failed",count:null},{runId:"invalid",count:null}]);
});

test("bounded lookup concurrency and empty selection", async () => {
  let active = 0, peak = 0;
  const count = async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setImmediate(resolve)); active--; return 1; };
  assert.deepEqual(await loadGraphPendingApprovals([], count), []);
  assert.equal(peak, 0);
  assert.equal((await loadGraphPendingApprovals(Array.from({length:25}, (_,i)=>String(i)), count)).length, 25);
  assert.equal(peak, 8);
});

test("rendering distinguishes unavailable from zero and never displays unselected counts", () => {
  const runs = ["zero", "unknown", "missing"].map(id => ({id,status:"completed"})) as Parameters<typeof renderGraphPendingApprovalsHtml>[0]["runs"];
  const html = renderGraphPendingApprovalsHtml({runs,pendingApprovalCounts:[{runId:"zero",count:0},{runId:"unknown",count:null},{runId:"unselected-private",count:99}]});
  assert.match(html, /<td>0<\/td>/);
  assert.equal(html.match(/<td>Unavailable<\/td>/g)?.length, 2);
  assert.ok(!html.includes("unselected-private"));
  assert.match(html, /Counts are a snapshot/);
  assert.equal(renderGraphPendingApprovalsHtml({runs:[]}), "");
});
