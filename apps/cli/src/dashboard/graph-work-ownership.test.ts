import test from "node:test";
import assert from "node:assert/strict";
import { summarizeGraphWorkOwnership } from "./graph-work-ownership.js";
import { renderGraphWorkOwnershipHtml } from "./pages/workflow-graph/view.js";
import type { WorkIntent } from "../../../../packages/reliability-control/src/index.js";

const intent = (owner:string, fileScopes:string[], objectiveHash=owner, projectId="project"):WorkIntent => ({projectId,owner,fileScopes,objectiveHash,expiresAt:"2030-01-01T00:00:00Z",fencingToken:"1"});

test("uses existing conflict policy for subtrees, globs, whole-project and matching objectives", () => {
  for (const [left,right] of [
    [intent("a",["src"]),intent("b",["src/app.ts"])],
    [intent("a",["src/*.ts"]),intent("b",["src/app.ts"])],
    [intent("a",[]),intent("b",["docs"])],
    [intent("a",["src"],"same"),intent("b",["docs"],"same")]
  ]) assert.deepEqual(summarizeGraphWorkOwnership([left!,right!]).conflicts,[{left:"a",right:"b"}]);
});

test("does not conflate distinct projects, disjoint work or same-owner records", () => {
  assert.deepEqual(summarizeGraphWorkOwnership([intent("a",["src"]),intent("b",["docs"])]).conflicts,[]);
  assert.deepEqual(summarizeGraphWorkOwnership([intent("a",[]),intent("b",[],"b","elsewhere")]).conflicts,[]);
  assert.deepEqual(summarizeGraphWorkOwnership([intent("a",[]),intent("a",[])]).conflicts,[]);
});

test("rendering distinguishes unavailable from empty and escapes owner and scope text", () => {
  assert.match(renderGraphWorkOwnershipHtml(undefined),/information unavailable/);
  const empty=renderGraphWorkOwnershipHtml(summarizeGraphWorkOwnership([]));
  assert.match(empty,/No registered active work intents/);
  assert.ok(!empty.includes("information unavailable"));
  const html=renderGraphWorkOwnershipHtml(summarizeGraphWorkOwnership([intent("<owner>",["<scope>"]),intent("peer",[])]));
  assert.ok(!html.includes("<owner>"));
  assert.match(html,/&lt;owner&gt;/);
  assert.match(html,/&lt;scope&gt;/);
  assert.match(html,/Whole project/);
  assert.match(html,/not execution permission/);
  assert.match(html,/Potential conflicts/);
});
