/** Pre-change verification baselines for repair stages.
 *
 * A repair stage's first run of a verification command on its clean parent,
 * before any write in the run, is that command's baseline; it costs no extra
 * execution. When a round would write before any check, its declared
 * verification commands run once on the clean parent first so a baseline
 * still exists (preWriteBaselineCommands). A later failure of the same command is attributed to the item
 * only when it adds failures, or fails in a file the item touched. A command
 * whose failures all pre-date the item is waived from the completion gates
 * only when another verification command passed for the current source, so an
 * item never integrates without any passing behavioral evidence. */

import type { CommandExecutionResult } from "../../local-tools/src/command-executor.js";
import { compareWithBaseline, failedTestIds, isFailureLine, type BaselineComparison } from "../../run-environments/src/baseline-verification.js";
import { normalizeActionText } from "./action-receipts.js";

/** Only failure lines are kept, bounded, so continuations stay small. */
export const BASELINE_EXCERPT_LIMIT = 20_000;

export interface BaselineObservation {
  commandLine: string;
  exitCode: number | null;
  timedOut: boolean;
  outputTruncated: boolean;
  failedTests: string[];
  failureExcerpt: string;
  artifactUri?: string;
}

type ActionLike = { type?: string; commandLine?: string; exitCode?: number | null; timedOut?: boolean;
  verificationRecipe?: { status?: string }; baselineObservation?: BaselineObservation; baselineComparison?: BaselineComparison };

export const sameCommand = (left: string, right: string) => normalizeActionText(left) === normalizeActionText(right);

/** Lines that identify failing tests and where they live. When the command's
 * output was cut, they come from the failure lines kept across the full
 * streams, so a long log still names every failing test. */
export function failureExcerpt(result: Pick<CommandExecutionResult, "stdout" | "stderr" | "failureLines">): { excerpt: string; truncated: boolean } {
  const source = result.failureLines ? result.failureLines.text : [result.stdout, result.stderr].filter(Boolean).join("\n");
  const excerpt = source.split(/\r?\n/u).filter(isFailureLine).join("\n");
  return { excerpt: excerpt.slice(0, BASELINE_EXCERPT_LIMIT), truncated: result.failureLines?.overflowed === true || excerpt.length > BASELINE_EXCERPT_LIMIT };
}

/** Cut output loses no failing test when every failure line was kept. */
const failuresLost = (result: Pick<CommandExecutionResult, "outputTruncated" | "failureLines">) => result.outputTruncated === true && !result.failureLines;

export function verificationBaselineObservation(result: CommandExecutionResult, artifactUri?: string): BaselineObservation {
  const { excerpt, truncated } = failureExcerpt(result);
  return { commandLine: result.commandLine, exitCode: result.exitCode, timedOut: result.timedOut, outputTruncated: failuresLost(result) || truncated,
    failedTests: failedTestIds(excerpt), failureExcerpt: excerpt, ...(artifactUri ? { artifactUri } : {}) };
}

/** Baselines recorded in this run, from this stage or an earlier one; the first per command wins. */
export function verificationBaselines(actionResults: readonly unknown[], priorActionResults: readonly unknown[] = []): BaselineObservation[] {
  const found: BaselineObservation[] = [];
  for (const value of [...priorActionResults, ...actionResults]) {
    const observation = value && typeof value === "object" ? (value as ActionLike).baselineObservation : undefined;
    if (observation && typeof observation.commandLine === "string" && !found.some(item => sameCommand(item.commandLine, observation.commandLine))) found.push(observation);
  }
  return found;
}

export const hasVerificationBaseline = (baselines: readonly BaselineObservation[], commandLine: string) =>
  baselines.some(item => sameCommand(item.commandLine, commandLine));

/** Declared verification commands to run on the clean parent before a
 * round's first write: only while the run has written nothing, only commands
 * the round would otherwise defer until after its writes, and only those
 * without a baseline yet. Order follows the round's own command order. */
export function preWriteBaselineCommands(input: { deferredCommands: readonly string[]; declaredCommands: readonly string[];
  baselines: readonly BaselineObservation[]; runWrites: number; isVerification: (command: string) => boolean }): string[] {
  if (input.runWrites > 0) return [];
  const chosen: string[] = [];
  for (const command of input.deferredCommands) {
    if (!input.declaredCommands.some(declared => sameCommand(declared, command))) continue;
    if (hasVerificationBaseline(input.baselines, command) || chosen.some(item => sameCommand(item, command))) continue;
    if (input.isVerification(command)) chosen.push(command);
  }
  return chosen;
}

/** Why a recorded baseline cannot support a test-by-test comparison, or null
 * when it can. An unusable baseline never waives anything: the command's later
 * failures block exactly as they would without one. */
export function baselineObservationUnusable(observation: BaselineObservation): string | null {
  if (observation.timedOut) return "it timed out";
  if (observation.outputTruncated) return "its output was truncated and its failing tests could not all be kept";
  if (observation.exitCode !== 0 && !observation.failedTests.length) return "its failing tests could not be identified";
  return null;
}

/** A prepared source-changing implement stage records the same baseline as a
 * repair stage: its required checks run once on the clean run workspace before
 * the run's first write, even when the round did not ask for them. */
export function implementStageRecordsBaseline(preparedWorkspace: boolean, pipeline: { sourceChanges?: boolean } | undefined, stageType: string): boolean {
  return preparedWorkspace && pipeline?.sourceChanges === true && stageType === "executor";
}

/** The receipt for a baseline that cannot support a test-by-test comparison. */
export function unusableBaselineReceipt(commandLine: string, observation: BaselineObservation, commandArtifactUri?: string) {
  const reason = baselineObservationUnusable(observation) ?? "unknown";
  return { actionType: "verification_baseline_unusable", target: commandLine, artifactKind: "verification_baseline_unusable",
    summary: `The clean-workspace baseline for \`${commandLine}\` cannot be compared test by test (${reason}); its later failures block as before.`,
    artifactContent: { commandLine, reason, commandArtifactUri: commandArtifactUri ?? null } };
}

/** A failed command that the round's failure path leaves to the completion
 * gate: a baseline run precedes every write, so its failures describe the clean
 * workspace; failures that all pre-date the item are waived by the gate only
 * beside a passing focused check. */
export function failureLeftToBaselineGate(observation: BaselineObservation | undefined, comparison: BaselineComparison | undefined): boolean {
  return Boolean(observation) || comparison?.status === "preexisting-only";
}

/** Compare a failed command with its baseline; undefined when there is none. */
export function compareCommandWithBaseline(baselines: readonly BaselineObservation[], result: CommandExecutionResult, touchedFiles: readonly string[]): BaselineComparison | undefined {
  if (result.exitCode === 0 && !result.timedOut) return undefined;
  const before = baselines.find(item => sameCommand(item.commandLine, result.commandLine));
  if (!before) return undefined;
  const after = failureExcerpt(result);
  return compareWithBaseline({ baseline: { exitCode: before.exitCode, timedOut: before.timedOut, outputTruncated: before.outputTruncated, output: before.failureExcerpt },
    candidate: { exitCode: result.exitCode, timedOut: result.timedOut, outputTruncated: failuresLost(result) || after.truncated, output: after.excerpt },
    touchedFiles });
}

/** The baseline verdict of this command's latest execution in the stage (its continuation included), so a
 * reused result keeps it for the completion gate and the agent. */
export function priorBaselineComparison(actionResults: readonly unknown[], commandLine: string): BaselineComparison | undefined {
  for (let index = actionResults.length - 1; index >= 0; index--) {
    const action = actionResults[index] as ActionLike | null;
    if (action && typeof action === "object" && action.type === "local_command" && typeof action.commandLine === "string" && sameCommand(action.commandLine, commandLine))
      return action.baselineComparison;
  }
  return undefined;
}

export const reusedBaselineVerdict = (actionResults: readonly unknown[], commandLine: string): { baselineComparison?: BaselineComparison } => {
  const baselineComparison = priorBaselineComparison(actionResults, commandLine);
  return baselineComparison ? { baselineComparison } : {};
};

/** What the agent is told when every failure of a command pre-dates the item. */
export function preexistingFailureNotes(agentId: string, commandLine: string, comparison: BaselineComparison | undefined) {
  if (comparison?.status !== "preexisting-only") return [];
  return [{ agentId, actionType: "preexisting_test_failures",
    summary: `Command ${commandLine} failed, but ${comparison.reason} These failures are not this item's: do not try to fix them, and do not rerun the command to get a pass. The completion gate waives them when a focused check for the touched files passes.` }];
}

function latestByCommand(actionResults: readonly unknown[]): Map<string, ActionLike> {
  const latest = new Map<string, ActionLike>();
  for (const value of actionResults) {
    if (!value || typeof value !== "object") continue;
    const action = value as ActionLike;
    if (typeof action.commandLine !== "string" || !["local_command", "local_command_reused"].includes(action.type ?? "")) continue;
    latest.set(normalizeActionText(action.commandLine), action);
  }
  return latest;
}

const passed = (action: ActionLike) => action.exitCode === 0 && action.timedOut === false && action.verificationRecipe?.status === "passed";

/** Commands whose latest failure only repeats the baseline's, provided another
 * verification command passed for the current source. */
export function waivedVerificationCommands(actionResults: readonly unknown[]): Set<string> {
  const latest = latestByCommand(actionResults);
  const preexisting = [...latest].filter(([, action]) => action.baselineComparison?.status === "preexisting-only").map(([command]) => command);
  if (!preexisting.length) return new Set();
  const focusedPass = [...latest].some(([command, action]) => !preexisting.includes(command) && passed(action));
  return focusedPass ? new Set(preexisting) : new Set();
}

/** Action results without the waived commands' observations. */
export function withoutWaivedCommands(actionResults: unknown[], waived: ReadonlySet<string>): unknown[] {
  if (!waived.size) return actionResults;
  return actionResults.filter(value => !(value && typeof value === "object" && typeof (value as ActionLike).commandLine === "string"
    && waived.has(normalizeActionText((value as ActionLike).commandLine!))));
}

const list = (values: readonly string[], limit = 5) => values.slice(0, limit).join(", ") + (values.length > limit ? ` and ${values.length - limit} more` : "");

/** A sentence that separates the item's own failures from pre-existing ones. */
export function baselineBlockDetail(actionResults: readonly unknown[]): string | null {
  const notes: string[] = [];
  for (const action of latestByCommand(actionResults).values()) {
    const comparison = action.baselineComparison;
    if (!comparison) continue;
    if (comparison.status === "new-failures") {
      const own = [...comparison.newFailures, ...comparison.touchedFailures];
      notes.push(`\`${action.commandLine}\` has failures this item introduced or touched${own.length ? `: ${list(own)}` : ""}`
        + (comparison.preexisting.length ? `; ${comparison.preexisting.length} other failure(s) already failed before the change` : ""));
    } else if (comparison.status === "preexisting-only") {
      notes.push(`\`${action.commandLine}\` fails only on tests that already failed before the change (${list(comparison.preexisting)}); `
        + "a project test-suite repair item was recorded, and this item still needs one passing focused verification command to integrate");
    }
  }
  return notes.length ? `Compared with the pre-change baseline: ${notes.join(". ")}.` : null;
}
