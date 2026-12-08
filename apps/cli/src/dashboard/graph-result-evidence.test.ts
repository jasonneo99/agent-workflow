import test from "node:test";
import assert from "node:assert/strict";
import type { Client } from "pg";
import { checkGraphResultEvidenceOnClient, loadGraphResultEvidence } from "./graph-result-evidence.js";
import { renderGraphResultEvidenceHtml } from "./pages/workflow-graph/view.js";

test("normal refresh never verifies acceptance or connects to storage", async()=>{
  assert.deepEqual(await loadGraphResultEvidence(["invalid-uuid","invalid-uuid"]),[{runId:"invalid-uuid",state:"unverified"}]);
  assert.deepEqual(await loadGraphResultEvidence([],true),[]);
});

test("only canonical positive verification marks selected source verified; checks at most five", async()=>{
  const calls:string[]=[];
  const candidates=Array.from({length:8},(_,i)=>({runId:`source-${i}`,reviewRunId:`review-${i}`,uri:`db://review/${i}`}));
  const client={query:async(_sql:string,args:unknown[])=>{assert.deepEqual(args,[candidates.map(r=>r.runId)]);return {rows:candidates};}} as unknown as Client;
  const rows=await checkGraphResultEvidenceOnClient(client,candidates.map(r=>r.runId),async(_c,input)=>{calls.push(input.reviewRunId);return input.reviewRunId==='review-0';});
  assert.equal(calls.length,5);
  assert.equal(rows[0].state,"verified");
  assert.equal(rows[1].state,"unverified");
  assert.equal(rows[5].state,"unverified");
  assert.equal(rows[5].checkedAt,undefined);
  assert.ok(rows[0].checkedAt);
});

test("foreign query rows cannot enter the selected source results",async()=>{
  const client={query:async()=>({rows:[{runId:"foreign",reviewRunId:"review",uri:"db://foreign"}]})} as unknown as Client;
  let called=false;
  assert.deepEqual(await checkGraphResultEvidenceOnClient(client,["selected"],async()=>{called=true;return true;}),[{runId:"selected",state:"unverified"}]);
  assert.equal(called,false);
});

test("rendering separates run status, unavailable, unverified and timestamped acceptance",()=>{
  const runs=["accepted","missing","unavailable"].map(id=>({id,status:"completed"})) as Parameters<typeof renderGraphResultEvidenceHtml>[0]["runs"];
  const html=renderGraphResultEvidenceHtml({runs,resultEvidence:[{runId:"accepted",state:"verified",checkedAt:"synthetic-check-time",reviewRunId:"review"},{runId:"unavailable",state:"unavailable"}]},new URLSearchParams("project=synthetic&view=network"));
  assert.match(html,/Independent acceptance verified/);
  assert.match(html,/Checked synthetic-check-time/);
  assert.match(html,/Unverified/);
  assert.match(html,/Check unavailable/);
  assert.match(html,/project=synthetic&amp;view=network&amp;checkAcceptance=1/);
  assert.match(html,/does not establish installed product acceptance/);
});
