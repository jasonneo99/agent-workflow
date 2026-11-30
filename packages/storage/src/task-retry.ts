/** Bounded automatic retries for holds that clear on their own.
 *
 * - Work-intent conflicts: another owner holds the project scope. The stage
 *   is requeued to run just after that holder's intent expires (3 tries).
 * - Lock holds: a database or file lock was busy. The stage is requeued with
 *   a 30/60/120 s backoff (3 tries).
 * - Source drift: the canonical file changed after the run was prepared. The
 *   run's workspace stays pinned to the source it was prepared from, so a
 *   retry cannot help; the stage blocks at once with the action that does
 *   (replay the item, which prepares from the current source).
 *
 * Only callers whose stage has not started executing should allow deferral;
 * others pass `defer: false` and still get the actionable message. Anything
 * else, and any hold still there after its tries, blocks as before. */

import { blockWorkflowTask } from "./workflow-task-outcomes.js";
import { deferWorkflowTaskForHold } from "./workflow-task-authority.js";

export type RetryableHold = "source-drift" | "work-intent" | "lock-hold";

export const RETRY_LIMITS: Record<RetryableHold, number> = { "source-drift": 0, "work-intent": 3, "lock-hold": 3 };

const SOURCE_DRIFT = /Canonical source changed since this run was prepared: (\S+)/u;
const WORK_INTENT = /Work intent conflicts with active owner (\S+?)\.?(?:\s|$)/u;
const LOCK_HOLD = /could not obtain lock|lock_not_available|canceling statement due to lock timeout|lock timeout|\.lock': File exists|Unable to create '[^']*\.lock'/iu;

export function retryableHold(reason: string): { kind: RetryableHold; subject: string } | null {
  const drift = SOURCE_DRIFT.exec(reason);
  if (drift) return { kind: "source-drift", subject: drift[1]! };
  const intent = WORK_INTENT.exec(reason);
  if (intent) return { kind: "work-intent", subject: intent[1]! };
  if (LOCK_HOLD.test(reason)) return { kind: "lock-hold", subject: "lock" };
  return null;
}

export function exhaustedHoldMessage(kind: RetryableHold, subject: string, attempts: number, runId: string): string {
  if (kind === "source-drift") return `The source file ${subject} changed after this run was prepared, and the run's workspace is pinned to the earlier source. `
    + `Let the concurrent change land, then replay the item (\`npm run agentflow -- replay-run ${runId}\`) so it prepares from the current source.`;
  if (kind === "work-intent") return `Work intent owner ${subject} still held the project scope after ${attempts} automatic retries. `
    + `Wait for it to finish or release it (\`npm run reliability -- intent release …\`), then requeue this item.`;
  return `A lock was still held after ${attempts} automatic retries. Check for a stuck process holding it, then requeue this item.`;
}

type BlockInput = Parameters<typeof blockWorkflowTask>[0];
export type HoldOutcome = { deferred: true; kind: RetryableHold; attempt: number; delaySeconds: number } | { deferred: false; kind: RetryableHold | null; lost?: true };

/** Requeue a retryable hold within its limit, otherwise block with the action to take. */
export async function blockOrDeferWorkflowTask(input: BlockInput, options: { defer?: boolean } = {}): Promise<HoldOutcome> {
  const hold = retryableHold(input.reason);
  if (!hold) {
    await blockWorkflowTask(input);
    return { deferred: false, kind: null };
  }
  let attempts = 0;
  if (options.defer !== false && RETRY_LIMITS[hold.kind] > 0) {
    const waited = await deferWorkflowTaskForHold({ taskId: input.taskId, runId: input.runId, workerId: input.workerId, fencingToken: input.fencingToken,
      kind: hold.kind, subject: hold.subject, reason: input.reason, limit: RETRY_LIMITS[hold.kind], ...(hold.kind === "work-intent" ? { intentOwner: hold.subject } : {}) });
    if (waited === null) return { deferred: false, kind: hold.kind, lost: true };
    if (waited.deferred) return { deferred: true, kind: hold.kind, attempt: waited.attempt, delaySeconds: waited.delaySeconds };
    attempts = waited.attempts;
  }
  const message = exhaustedHoldMessage(hold.kind, hold.subject, attempts, input.runId);
  await blockWorkflowTask({ ...input, summary: `${input.summary}\n${message}`, reason: `${input.reason}\n${message}`,
    artifact: { ...input.artifact, automaticRetries: { kind: hold.kind, attempts, limit: RETRY_LIMITS[hold.kind] } } });
  return { deferred: false, kind: hold.kind };
}
