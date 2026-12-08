/** Compare a candidate's verification failures with the same command's result
 * on the unchanged baseline revision.
 *
 * A project whose suite already fails used to block every item, including
 * docs-only work and repairs whose fix was already present. With a baseline,
 * only failures the candidate introduced, or failures in files it touched,
 * are attributed to the item. Anything the comparison cannot establish
 * exactly (no baseline, timeouts, truncated output, failures that cannot be
 * identified) stays an item failure, as before. */

import { createHash } from "node:crypto";

export interface VerificationObservation {
  exitCode: number | null;
  timedOut?: boolean;
  outputTruncated?: boolean;
  output: string;
}

export interface BaselineComparison {
  status: "passed" | "preexisting-only" | "new-failures" | "unknown";
  newFailures: string[];
  preexisting: string[];
  touchedFailures: string[];
  reason: string;
}

const strip = (value: string) => value.replace(/\u001b\[[0-9;]*m/gu, "").replace(/\s+\(\d+(?:\.\d+)?m?s\)\s*$/u, "").trim();

/** Failing test identities from node --test (spec or TAP), unittest and pytest output. */
export function failedTestIds(output: string): string[] {
  const ids = new Set<string>();
  const lines = output.split(/\r?\n/u).map(line => line.replace(/\u001b\[[0-9;]*m/gu, ""));
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^\s*✖ failing tests:\s*$/u.test(line)) continue;
    const pytest = /^(?:FAILED|ERROR) (\S+?)(?: - .*)?$/u.exec(line);
    if (pytest) { ids.add(pytest[1]!); continue; }
    const unittest = /^(?:FAIL|ERROR): (\S+) \(([^)]+)\)/u.exec(line);
    if (unittest) { ids.add(unittest[2]!.endsWith(`.${unittest[1]}`) ? unittest[2]! : `${unittest[2]}.${unittest[1]}`); continue; }
    const tap = /^\s*not ok \d+ - (.+?)(?:\s+#\s+(?:TODO|SKIP)\b.*)?$/u.exec(line);
    if (tap && !/#\s+(?:TODO|SKIP)\b/u.test(line)) { ids.add(strip(tap[1]!)); continue; }
    // The spec reporter repeats failures under "✖ failing tests:"; the set dedupes them.
    const spec = /^\s*✖ (.+)$/u.exec(line);
    if (spec) ids.add(strip(spec[1]!));
  }
  return [...ids].filter(Boolean).sort();
}

/** A line that names a failing test or where it lives. */
export function isFailureLine(line: string): boolean {
  return failedTestIds(line).length > 0 || /^\s*test at \S/u.test(line);
}

/** Failure lines kept from a whole output stream, so a bounded capture that
 * drops the middle of a long log still names every failing test. */
export interface FailureLines { text: string; overflowed: boolean }
export const FAILURE_LINE_LIMIT = 20_000;
const PARTIAL_LINE_LIMIT = 4_096;

export function createFailureLineCollector(limit = FAILURE_LINE_LIMIT): { append(chunk: string): void; result(): FailureLines } {
  let partial = "", text = "", overflowed = false;
  const keep = (raw: string) => {
    const line = raw.replace(/\r$/u, "");
    if (!isFailureLine(line)) return;
    const next = text ? `${text}\n${line}` : line;
    if (next.length > limit) overflowed = true; else text = next;
  };
  return {
    append(chunk) {
      const parts = (partial + chunk).split("\n");
      // A line's start decides whether it names a test; an endless line keeps only its start.
      partial = (parts.pop() ?? "").slice(0, PARTIAL_LINE_LIMIT);
      for (const line of parts) keep(line);
    },
    result() {
      if (partial) { keep(partial); partial = ""; }
      return { text, overflowed };
    }
  };
}

/** Both streams' failure lines; overflowed when either stream's list did. */
export function mergeFailureLines(...values: FailureLines[]): FailureLines {
  return { text: values.map(value => value.text).filter(Boolean).join("\n"), overflowed: values.some(value => value.overflowed) };
}

function referencesFile(output: string, file: string): boolean {
  return file.length > 0 && output.includes(file);
}

/** unittest names a test by its dotted module path, not its file. */
function pythonModule(file: string): string {
  return file.endsWith(".py") ? `${file.slice(0, -3).split("/").join(".")}.` : "\0";
}

/** Classify a candidate result against its baseline. */
export function compareWithBaseline(input: { baseline?: VerificationObservation; candidate: VerificationObservation; touchedFiles: readonly string[] }): BaselineComparison {
  const { baseline, candidate } = input;
  const none = { newFailures: [], preexisting: [], touchedFailures: [] };
  if (candidate.exitCode === 0 && !candidate.timedOut) return { status: "passed", ...none, reason: "The candidate passed." };
  if (!baseline) return { status: "unknown", ...none, reason: "No baseline result exists for this command." };
  if (candidate.timedOut || candidate.outputTruncated || baseline.timedOut || baseline.outputTruncated) {
    return { status: "unknown", ...none, reason: "A timed-out or truncated result cannot be compared exactly." };
  }
  if (baseline.exitCode === 0) {
    const failures = failedTestIds(candidate.output);
    return { status: "new-failures", newFailures: failures, preexisting: [], touchedFailures: [], reason: "The baseline passed, so every candidate failure is new." };
  }
  const before = new Set(failedTestIds(baseline.output));
  const after = failedTestIds(candidate.output);
  if (!after.length || !before.size) return { status: "unknown", ...none, reason: "The failing tests could not be identified exactly." };
  const newFailures = after.filter(id => !before.has(id));
  const preexisting = after.filter(id => before.has(id));
  // A failure in a file the candidate touched is the candidate's to fix, even
  // when the same test failed before: the change may have altered why.
  const touchedFailures = preexisting.filter(id => input.touchedFiles.some(file => id.includes(file) || id.startsWith(pythonModule(file))
    || (referencesFile(candidate.output, file) && !referencesFile(baseline.output, file))));
  if (newFailures.length || touchedFailures.length) {
    return { status: "new-failures", newFailures, preexisting: preexisting.filter(id => !touchedFailures.includes(id)), touchedFailures,
      reason: `${newFailures.length} new failure${newFailures.length === 1 ? "" : "s"} and ${touchedFailures.length} in touched files.` };
  }
  return { status: "preexisting-only", newFailures: [], preexisting, touchedFailures: [],
    reason: `All ${preexisting.length} failing test${preexisting.length === 1 ? "" : "s"} already failed on the baseline revision; none is in a touched file.` };
}

export function failureFingerprint(command: string, failures: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([command, [...failures].sort()])).digest("hex");
}
