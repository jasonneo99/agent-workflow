import assert from "node:assert/strict";
import test from "node:test";

import type { StuckItem } from "./stuck-items.js";
import { applyTriageGroup, buildTriageProposal, causeSignature } from "./stuck-triage.js";

const item = (n: number, level: StuckItem["level"], reason: string, ageHours = 80): StuckItem => ({
  runId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "blocked", workflowId: "build-feature", projectName: `Synthetic ${n % 2}`,
  projectRootUri: "file:///synthetic", since: "2026-01-01", ageHours, level, reason, nextStep: "next" });

test("causes ignore ids, numbers, paths and hashes", () => {
  assert.equal(causeSignature("Verification command failed: npm test (exit code 1); see db://workflow_runs/00000000-0000-4000-8000-000000000001/x"),
    causeSignature("Verification command failed: npm test (exit code 2); see db://workflow_runs/00000000-0000-4000-8000-000000000002/x"));
  assert.equal(causeSignature("Image build failed in /srv/one/two"), causeSignature("Image build failed in /opt/three/four/five"));
});

test("groups get one proposed action each and nothing is applied by building them", () => {
  const items = [item(1, "host", "failed to connect to the docker API"), item(2, "host", "failed to connect to the docker API"),
    item(3, "project", "Repair commits are not enabled by the owning project's exact capability."),
    item(4, "item", "Source is historical, superseded or dismissed."),
    item(5, "item", "Provider execution failed.", 800), item(6, "item", "Provider execution failed.", 900),
    item(7, "item", "Verification command failed: npm test (exit code 1)")];
  const proposal = buildTriageProposal(items, { olderThanHours: 72 });
  assert.equal(proposal.total, 7);
  const of = (prefix: string) => { const group = proposal.groups.find(entry => entry.cause.startsWith(prefix))!; return [group.action, group.count]; };
  assert.deepEqual(of("failed to connect"), ["requeue-after-fix", 2]);
  assert.deepEqual(of("Repair commits"), ["requeue-after-fix", 1]);
  assert.deepEqual(of("Source is historical"), ["dismiss-obsolete", 1]);
  assert.deepEqual(of("Provider execution"), ["dismiss-obsolete", 2]);
  assert.deepEqual(of("Verification command"), ["needs-you", 1]);
  assert.deepEqual(proposal.groups.map(group => group.action), ["requeue-after-fix", "requeue-after-fix", "dismiss-obsolete", "dismiss-obsolete", "needs-you"]);
});

test("applying needs the exact preview digest, refuses needs-you and reports skips", async () => {
  const items = [item(1, "host", "failed to connect to the docker API"), item(2, "host", "failed to connect to the docker API"), item(3, "item", "Verification failed")];
  const proposal = buildTriageProposal(items, { olderThanHours: 72 });
  const host = proposal.groups.find(group => group.level === "host")!;
  const calls: string[] = [];
  const handlers = { requeue: async (runId: string) => { calls.push(`requeue ${runId}`); if (runId.endsWith("2")) throw Error("not resumable"); return true; },
    dismiss: async (runId: string) => { calls.push(`dismiss ${runId}`); return true; } };
  await assert.rejects(applyTriageGroup(proposal, { groupId: host.groupId, confirm: "wrong", actor: "tester" }, handlers), /changed since the preview/u);
  const needsYou = proposal.groups.find(group => group.action === "needs-you")!;
  await assert.rejects(applyTriageGroup(proposal, { groupId: needsYou.groupId, confirm: needsYou.confirmDigest, actor: "tester" }, handlers), /never applied in bulk/u);
  assert.deepEqual(calls, []);
  // A group whose membership changed gets a new digest, so an old confirmation is refused.
  const grown = buildTriageProposal([...items, item(4, "host", "failed to connect to the docker API")], { olderThanHours: 72 });
  await assert.rejects(applyTriageGroup(grown, { groupId: host.groupId, confirm: host.confirmDigest, actor: "tester" }, handlers), /changed since the preview/u);
  const result = await applyTriageGroup(proposal, { groupId: host.groupId, confirm: host.confirmDigest, actor: "tester" }, handlers);
  assert.deepEqual(result.applied, [items[0]!.runId]);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0]!.reason, /not resumable/u);
  assert.deepEqual(calls, [`requeue ${items[0]!.runId}`, `requeue ${items[1]!.runId}`]);
});

test("rate limits and dirty checkouts are host blocks, environment bindings are project blocks", async () => {
  const { classifyBlockLevel } = await import("./stuck-items.js");
  const rateLimit = "Codex CLI rate limited [exit 1] (diagnostic abc). Detail: {}";
  const dirty = "Verify failed on pre-existing uncommitted changes outside this run's footprint: apps/cli/src/x.test.ts";
  const binding = "A source write needs a declared environment binding: src/x.ts";
  assert.equal(classifyBlockLevel(rateLimit), "host");
  assert.equal(classifyBlockLevel("ENVIRONMENTAL_VERIFY_FAILURE: verify command failed"), "host");
  assert.equal(classifyBlockLevel(dirty), "host");
  assert.equal(classifyBlockLevel(binding), "project");
  const proposal = buildTriageProposal([item(1, "host", rateLimit), item(2, "host", dirty), item(3, "project", binding)], { olderThanHours: 1 });
  const of = (prefix: string) => proposal.groups.find(group => group.cause.startsWith(prefix))!;
  assert.equal(of("Codex CLI rate limited").action, "requeue-after-fix");
  assert.match(of("Codex CLI rate limited").fix, /rate-limit window/u);
  assert.match(of("Verify failed on pre-existing").fix, /Commit or discard the uncommitted files/u);
  assert.match(of("A source write needs").fix, /project upgrade/u);
});
