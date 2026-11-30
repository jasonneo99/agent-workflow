import assert from "node:assert/strict";
import test from "node:test";

import { buildTriageProposal } from "../../../../packages/storage/src/stuck-triage.js";
import { renderStuckItemsHtml } from "./stuck-items.js";

test("the stuck-items page labels levels, escapes recorded text and offers no actions", () => {
  const html = renderStuckItemsHtml([
    { runId: "00000000-0000-4000-8000-000000000001", status: "blocked", workflowId: "build-feature", projectName: "Synthetic <project>", projectRootUri: "file:///synthetic",
      since: "2026-01-01", ageHours: 80, level: "host", reason: "failed to connect to the docker API <script>", nextStep: "Fix the host problem" },
    { runId: "00000000-0000-4000-8000-000000000002", status: "failed", workflowId: "review-pr", projectName: "Synthetic", projectRootUri: "file:///synthetic",
      since: "2026-01-01", ageHours: 90, level: "item", reason: "Verification failed", nextStep: "Review the item" }
  ], 72);
  assert.match(html, /more than 72 hours/u);
  assert.match(html, /level-host">Host</u);
  assert.match(html, /level-item">Item</u);
  assert.doesNotMatch(html, /<script>/u);
  assert.match(html, /&lt;script&gt;/u);
  assert.doesNotMatch(html, /<form|<button|method="post"/iu);
  assert.match(renderStuckItemsHtml([], 72), /No stuck items\./u);
  assert.match(renderStuckItemsHtml([], 72, undefined, { total: 5, last24h: 2 }), /<strong>2<\/strong><span>Deadlocks captured \(24h\) · 5 in log<\/span>/u);
  assert.doesNotMatch(renderStuckItemsHtml([], 72), /Deadlocks captured/u);
});

test("the triage section is a dry run with CLI apply commands and none for needs-you groups", () => {
  const items = [
    { runId: "00000000-0000-4000-8000-000000000001", status: "blocked", workflowId: "build-feature", projectName: "Synthetic", projectRootUri: "file:///synthetic",
      since: "2026-01-01", ageHours: 80, level: "host" as const, reason: "failed to connect to the docker API", nextStep: "Fix the host" },
    { runId: "00000000-0000-4000-8000-000000000002", status: "failed", workflowId: "review-pr", projectName: "Synthetic", projectRootUri: "file:///synthetic",
      since: "2026-01-01", ageHours: 90, level: "item" as const, reason: "Verification failed", nextStep: "Review" }];
  const triage = buildTriageProposal(items, { olderThanHours: 72 });
  const html = renderStuckItemsHtml(items, 72, triage);
  assert.match(html, /Proposed triage \(dry run\)/u);
  assert.equal((html.match(/stuck-triage --apply/gu) ?? []).length, 1);
  assert.match(html, /Needs you/u);
  assert.doesNotMatch(html, /<form|<button|method="post"/iu);
});
