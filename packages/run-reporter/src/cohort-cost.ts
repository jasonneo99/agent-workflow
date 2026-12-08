/** Reporting inputs must come from frozen enrollment and canonical independent
 * verification. This module neither verifies acceptance nor grants authority. */
export interface CostCohortRun {
  id: string;
  /** Stable frozen task identity, shared by replacement and repair runs. */
  taskId: string;
  status: string;
  humanReworkMinutes: number | null;
}
export interface CostCohortAttempt {
  id: string;
  runId: string;
  provider: string;
  outcome: "completed" | "failed" | "skipped";
  retry: number | null;
  costUsd: number | null;
  costSource: "reported" | "estimated" | "unknown";
}
export interface CostCohortInput {
  runs: CostCohortRun[];
  attempts: CostCohortAttempt[];
  /** Includes replacement runs and outside repairs for each frozen real task. */
  cohortLineageComplete: boolean;
  /** Absence of a best-effort receipt alone cannot establish completeness. */
  attemptInventoryComplete: boolean;
  /** Only IDs already verified against the exact artifact and original request. */
  canonicallyVerifiedAcceptedRunIds: string[];
}
const finite = (value: number) => Number.isFinite(value) && value >= 0;
const round = (value: number) => Math.round(value * 1e6) / 1e6;

export function buildCostCohortReport(input: CostCohortInput) {
  const runs = new Map<string, CostCohortRun>();
  for (const run of input.runs) {
    if (!run.id || !run.taskId || !run.status || runs.has(run.id) || (run.humanReworkMinutes !== null && !finite(run.humanReworkMinutes))) throw Error("Invalid or duplicate cohort run");
    runs.set(run.id, run);
  }
  const accepted = new Set(input.canonicallyVerifiedAcceptedRunIds);
  if (accepted.size !== input.canonicallyVerifiedAcceptedRunIds.length || [...accepted].some(id => runs.get(id)?.status !== "completed")) throw Error("Acceptance must identify distinct completed cohort runs");
  const acceptedTasks = new Set([...accepted].map(id => runs.get(id)!.taskId));
  const attempts = new Map<string, CostCohortAttempt>();
  let duplicateObservations = 0;
  for (const attempt of input.attempts) {
    if (!attempt.id || !attempt.provider || !runs.has(attempt.runId)
      || !["completed", "failed", "skipped"].includes(attempt.outcome)
      || (attempt.retry !== null && (!Number.isSafeInteger(attempt.retry) || attempt.retry < 0))
      || (attempt.outcome === "skipped" && attempt.costUsd !== null)
      || !["reported", "estimated", "unknown"].includes(attempt.costSource)
      || (attempt.costUsd === null ? attempt.costSource !== "unknown" : !finite(attempt.costUsd) || attempt.costSource === "unknown")) throw Error("Invalid or unattributed cohort attempt");
    const prior = attempts.get(attempt.id);
    if (prior) {
      if (["runId", "provider", "outcome", "retry", "costUsd", "costSource"].some(key => prior[key as keyof CostCohortAttempt] !== attempt[key as keyof CostCohortAttempt])) throw Error("Conflicting observations for one provider attempt");
      duplicateObservations += 1;
    } else attempts.set(attempt.id, attempt);
  }
  const sent = [...attempts.values()].filter(attempt => attempt.outcome !== "skipped");
  const knownCost = sent.filter(attempt => attempt.costUsd !== null);
  const knownCostSubtotalUsd = knownCost.length ? round(knownCost.reduce((sum, attempt) => sum + attempt.costUsd!, 0)) : null;
  const costComplete = input.attemptInventoryComplete && knownCost.length === sent.length;
  const estimatedCostAttempts = knownCost.filter(attempt => attempt.costSource === "estimated").length;
  const accountedProviderCostUsd = costComplete ? knownCostSubtotalUsd ?? 0 : null;
  const reportedCostComplete = costComplete && estimatedCostAttempts === 0;
  const completeProviderCostUsd = reportedCostComplete ? accountedProviderCostUsd : null;
  const rework = input.runs.filter(run => run.humanReworkMinutes !== null);
  const knownHumanReworkSubtotalMinutes = rework.length ? round(rework.reduce((sum, run) => sum + run.humanReworkMinutes!, 0)) : null;
  const humanReworkComplete = input.runs.length > 0 && rework.length === input.runs.length;
  const completeHumanReworkMinutes = humanReworkComplete ? knownHumanReworkSubtotalMinutes : null;
  const denominatorUsable = input.cohortLineageComplete && acceptedTasks.size > 0;
  const statuses = new Map<string, number>();
  for (const run of input.runs) statuses.set(run.status, (statuses.get(run.status) ?? 0) + 1);
  const statusCounts = Object.fromEntries(statuses);
  return {
    version: 1, readOnly: true, authority: "none", runs: runs.size, tasks: new Set(input.runs.map(run => run.taskId)).size, statusCounts,
    independentlyAcceptedResults: acceptedTasks.size,
    cohortLineageComplete: input.cohortLineageComplete, attemptInventoryComplete: input.attemptInventoryComplete,
    providerAttempts: sent.length, failedProviderAttempts: sent.filter(attempt => attempt.outcome === "failed").length,
    skippedRoutes: attempts.size - sent.length, duplicateObservations,
    knownRetryCalls: sent.filter(attempt => attempt.retry !== null && attempt.retry > 0).length,
    attemptsWithUnknownRetryOrdinal: sent.filter(attempt => attempt.retry === null).length,
    knownCostAttempts: knownCost.length, unknownCostAttempts: sent.length - knownCost.length,
    reportedCostAttempts: knownCost.filter(attempt => attempt.costSource === "reported").length,
    estimatedCostAttempts,
    knownCostSubtotalUsd, accountedProviderCostUsd, completeProviderCostUsd,
    providerCostPerIndependentlyAcceptedResultUsd: denominatorUsable && completeProviderCostUsd !== null ? round(completeProviderCostUsd / acceptedTasks.size) : null,
    knownHumanReworkRuns: rework.length, unknownHumanReworkRuns: runs.size - rework.length,
    knownHumanReworkSubtotalMinutes, completeHumanReworkMinutes,
    humanReworkMinutesPerIndependentlyAcceptedResult: denominatorUsable && completeHumanReworkMinutes !== null ? round(completeHumanReworkMinutes / acceptedTasks.size) : null,
    baselineComplete: denominatorUsable && reportedCostComplete && humanReworkComplete,
    gaps: [
      ...(!input.cohortLineageComplete ? ["cohort-lineage-incomplete"] : []),
      ...(!input.attemptInventoryComplete ? ["attempt-inventory-incomplete"] : []),
      ...(!acceptedTasks.size ? ["no-independently-accepted-results"] : []),
      ...(knownCost.length !== sent.length ? ["provider-cost-incomplete"] : []),
      ...(estimatedCostAttempts ? ["provider-cost-estimated"] : []),
      ...(!humanReworkComplete ? ["human-rework-incomplete"] : [])
    ]
  };
}
