/** Self-contained helpers used by the worker loop in executor.ts: repair
 * verifier scheduling, lease-loss errors, stage-pattern normalization and
 * telemetry number checks. */
import type { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import type { StageExecutionInput } from "../../model-providers/src/types.js";
import { materializeVerificationRecipes } from "../../storage/src/partner-recovery-admission.js";
import type { WorkerResult } from "./worker-types.js";

/** Schedule only declared, allowlisted candidate tests through ordinary action
 * approval and command execution. A model's review cannot replace execution.
 * Any current-task observation inhibits rescheduling, including a failed test. */
export function missingRepairVerifierCommands(project: ReturnType<typeof projectConfigSchema.parse>, verifier: boolean,
  candidateFiles: readonly string[] | undefined, requested: readonly string[], observations: readonly unknown[]): string[] {
  if (!verifier || !project.execution.repair_commits?.enabled || !candidateFiles?.length) return [];
  const seen = new Set([...requested, ...observations.flatMap(value => value && typeof value === "object"
    && typeof (value as { commandLine?: unknown }).commandLine === "string" ? [(value as { commandLine: string }).commandLine] : [])]);
  const declared = (project.actions.verification_recipes ?? []).filter(recipe => recipe.source_paths.some(file => candidateFiles.includes(file)))
    .flatMap(recipe => materializeVerificationRecipes({ ...project, actions: { ...project.actions, verification_recipes: [recipe] } }, recipe.source_paths));
  return [...new Set(declared)].filter(command => !seen.has(command));
}

export function repairVerifierNeedsCheckpoint(project: ReturnType<typeof projectConfigSchema.parse>, verifier: boolean, workflowId: string, hasCandidate: boolean): boolean {
  return verifier && project.execution.repair_commits?.enabled === true
    && (hasCandidate || workflowId === "repair-blocked-item" || workflowId.startsWith("partner-repair-"));
}

export class LostWorkflowTaskLeaseError extends Error {
  constructor(taskId: string) {
    super(`Worker lost ownership of workflow task ${taskId}; no further side effects may be dispatched.`);
    this.name = "LostWorkflowTaskLeaseError";
  }
}

export function isStaleLeaseError(error: unknown): boolean {
  return error instanceof Error && /stale workflow fencing token|expired task lease/iu.test(error.message);
}

export type StagePattern = NonNullable<StageExecutionInput["stagePattern"]>;

export function normalizeStagePattern(value: unknown): StagePattern {
  if (!value || typeof value !== "object") {
    return {
      type: "executor",
      requiresVerifier: false,
      promotionGate: "none",
      stopConditions: []
    };
  }
  const record = value as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "executor";
  const maxIterations = Number.isInteger(record.max_iterations)
    ? Number(record.max_iterations)
    : Number.isInteger(record.maxIterations)
      ? Number(record.maxIterations)
      : undefined;
  const promotionGate = typeof record.promotion_gate === "string"
    ? record.promotion_gate
    : typeof record.promotionGate === "string"
      ? record.promotionGate
      : "none";
  const requiresVerifier = typeof record.requires_verifier === "boolean"
    ? record.requires_verifier
    : typeof record.requiresVerifier === "boolean"
      ? record.requiresVerifier
      : false;
  const rawStopConditions = Array.isArray(record.stop_conditions)
    ? record.stop_conditions
    : Array.isArray(record.stopConditions)
      ? record.stopConditions
      : [];
  return {
    type,
    maxIterations: maxIterations && maxIterations > 0 ? Math.min(maxIterations, 25) : undefined,
    requiresVerifier,
    promotionGate,
    stopConditions: rawStopConditions.filter((item): item is string => typeof item === "string")
  };
}

export function finiteTelemetryNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Run single-item worker ticks in `concurrency` lanes until `limit` items are
 * claimed or a lane finds nothing to claim. */
export async function runTicksConcurrently(limit: number, concurrency: number, tick: () => Promise<WorkerResult>): Promise<WorkerResult> {
  const result: WorkerResult = { claimed: 0, completed: 0, failed: 0, providerFailures: [] };
  let remaining = limit;
  const runLane = async (): Promise<void> => {
    while (remaining > 0) {
      remaining -= 1;
      const next = await tick();
      result.claimed += next.claimed;
      result.completed += next.completed;
      result.failed += next.failed;
      result.providerFailures.push(...next.providerFailures);
      if (next.claimed === 0) {
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, runLane));
  return result;
}
