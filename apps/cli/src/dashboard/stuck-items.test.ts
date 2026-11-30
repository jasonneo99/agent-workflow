import assert from "node:assert/strict";
import test from "node:test";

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
});
