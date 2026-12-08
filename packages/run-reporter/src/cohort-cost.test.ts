import assert from "node:assert/strict";
import test from "node:test";
import { buildCostCohortReport, type CostCohortInput } from "./cohort-cost.js";

function fixture(): CostCohortInput {
  return {
    runs: [{ id: "failed-run", taskId: "task", status: "failed", humanReworkMinutes: 4 },
      { id: "accepted-run", taskId: "task", status: "completed", humanReworkMinutes: 6 }],
    attempts: [
      { id: "first", runId: "failed-run", provider: "synthetic", outcome: "failed", retry: 0, costUsd: 1, costSource: "reported" },
      { id: "retry", runId: "accepted-run", provider: "synthetic", outcome: "completed", retry: 1, costUsd: 2, costSource: "reported" },
      { id: "skipped", runId: "accepted-run", provider: "unavailable", outcome: "skipped", retry: 0, costUsd: null, costSource: "unknown" }
    ],
    cohortLineageComplete: true, attemptInventoryComplete: true, canonicallyVerifiedAcceptedRunIds: ["accepted-run"]
  };
}

test("cohort numerator includes failed runs, retries and human rework, with duplicate snapshots counted once", () => {
  const input = fixture(); input.attempts.push({ ...input.attempts[0] });
  const before = JSON.stringify(input), report = buildCostCohortReport(input);
  assert.equal(report.runs, 2); assert.equal(report.tasks, 1);
  assert.deepEqual(report.statusCounts, { failed: 1, completed: 1 });
  assert.equal(report.providerAttempts, 2); assert.equal(report.failedProviderAttempts, 1);
  assert.equal(report.knownRetryCalls, 1); assert.equal(report.skippedRoutes, 1); assert.equal(report.duplicateObservations, 1);
  assert.equal(report.providerCostPerIndependentlyAcceptedResultUsd, 3);
  assert.equal(report.reportedCostAttempts, 2); assert.equal(report.estimatedCostAttempts, 0);
  assert.equal(report.humanReworkMinutesPerIndependentlyAcceptedResult, 10);
  assert.equal(report.baselineComplete, true); assert.equal(report.authority, "none");
  assert.equal(JSON.stringify(input), before);
});

test("estimated API-equivalent prices do not become measured provider cost or a complete baseline", () => {
  const input = fixture(); input.attempts[1].costSource = "estimated";
  const report = buildCostCohortReport(input);
  assert.equal(report.accountedProviderCostUsd, 3);
  assert.equal(report.completeProviderCostUsd, null);
  assert.equal(report.providerCostPerIndependentlyAcceptedResultUsd, null);
  assert.equal(report.estimatedCostAttempts, 1); assert.equal(report.baselineComplete, false);
  assert.ok(report.gaps.includes("provider-cost-estimated"));
});

test("missing failed-attempt cost and human effort remain unknown rather than zero", () => {
  const input = fixture();
  Object.assign(input.attempts[0], { costUsd: null, costSource: "unknown", retry: null });
  input.runs[0].humanReworkMinutes = null;
  const report = buildCostCohortReport(input);
  assert.equal(report.knownCostSubtotalUsd, 2); assert.equal(report.unknownCostAttempts, 1);
  assert.equal(report.completeProviderCostUsd, null); assert.equal(report.providerCostPerIndependentlyAcceptedResultUsd, null);
  assert.equal(report.knownHumanReworkSubtotalMinutes, 6); assert.equal(report.completeHumanReworkMinutes, null);
  assert.equal(report.humanReworkMinutesPerIndependentlyAcceptedResult, null);
  assert.equal(report.attemptsWithUnknownRetryOrdinal, 1); assert.equal(report.baselineComplete, false);
});

test("absence of accepted results, inventory or replacement lineage withholds per-result claims", () => {
  for (const change of [
    { canonicallyVerifiedAcceptedRunIds: [] }, { attemptInventoryComplete: false }, { cohortLineageComplete: false }
  ]) {
    const report = buildCostCohortReport({ ...fixture(), ...change });
    assert.equal(report.providerCostPerIndependentlyAcceptedResultUsd, null);
    assert.equal(report.baselineComplete, false);
  }
  const empty = buildCostCohortReport({ runs: [], attempts: [], canonicallyVerifiedAcceptedRunIds: [], cohortLineageComplete: false, attemptInventoryComplete: false });
  assert.equal(empty.knownCostSubtotalUsd, null); assert.equal(empty.completeProviderCostUsd, null);
});

test("accepted replacement runs cannot multiply the result denominator", () => {
  const input = fixture(); input.runs[0].status = "completed";
  input.canonicallyVerifiedAcceptedRunIds.push("failed-run");
  assert.equal(buildCostCohortReport(input).independentlyAcceptedResults, 1);
  assert.equal(buildCostCohortReport(input).providerCostPerIndependentlyAcceptedResultUsd, 3);
});

test("conflicting identities, foreign attempts and invalid measurements are rejected", () => {
  const conflict = fixture(); conflict.attempts.push({ ...conflict.attempts[0], costUsd: 99 });
  assert.throws(() => buildCostCohortReport(conflict), /Conflicting/);
  for (const patch of [{ runId: "foreign" }, { retry: -1 }, { retry: 1.5 }, { costUsd: Number.NaN }, { costUsd: -1 },
    { costSource: "unknown" }, { outcome: "skipped" }]) {
    const input = fixture(); Object.assign(input.attempts[0], patch);
    assert.throws(() => buildCostCohortReport(input), /Invalid/);
  }
  const foreign = fixture(); foreign.canonicallyVerifiedAcceptedRunIds = ["foreign"];
  assert.throws(() => buildCostCohortReport(foreign), /Acceptance/);
  const incomplete = fixture(); incomplete.canonicallyVerifiedAcceptedRunIds = ["failed-run"];
  assert.throws(() => buildCostCohortReport(incomplete), /Acceptance/);
});

test("observed zero cost and zero rework are valid evidence", () => {
  const input = fixture(); input.runs.forEach(run => { run.humanReworkMinutes = 0; });
  input.attempts.forEach(attempt => { if (attempt.outcome !== "skipped") Object.assign(attempt, { costUsd: 0, costSource: "reported" }); });
  const report = buildCostCohortReport(input);
  assert.equal(report.providerCostPerIndependentlyAcceptedResultUsd, 0);
  assert.equal(report.humanReworkMinutesPerIndependentlyAcceptedResult, 0);
});
