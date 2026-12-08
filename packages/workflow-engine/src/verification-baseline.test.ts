import assert from "node:assert/strict";
import test from "node:test";

import type { CommandExecutionResult } from "../../local-tools/src/command-executor.js";
import { preexistingFailureNotes, priorBaselineComparison, reusedBaselineVerdict, baselineBlockDetail, baselineObservationUnusable, compareCommandWithBaseline, failureLeftToBaselineGate, implementStageRecordsBaseline, unusableBaselineReceipt, failureExcerpt, hasVerificationBaseline, preWriteBaselineCommands, verificationBaselineObservation, verificationBaselines,
  waivedVerificationCommands, withoutWaivedCommands } from "./verification-baseline.js";

const result = (commandLine: string, exitCode: number, stdout = ""): CommandExecutionResult =>
  ({ commandLine, cwd: "/work", exitCode, signal: null, stdout, stderr: "", durationMs: 1, timedOut: false });
const observation = verificationBaselineObservation(result("npm test", 1, "collected 9 items\nFAILED tests/test_old.py::test_flaky - boom\n"), "db://artifact/1");
const baseline = { type: "local_command", commandLine: "npm test", exitCode: 1, timedOut: false, baselineObservation: observation };
const baselines = [observation];

test("the first pre-write observation per command is the run's baseline", () => {
  assert.deepEqual(observation.failedTests, ["tests/test_old.py::test_flaky"]);
  assert.equal(observation.failureExcerpt, "FAILED tests/test_old.py::test_flaky - boom", "only failure lines are kept");
  const later = { ...baseline, baselineObservation: { ...observation, failedTests: [] } };
  assert.deepEqual(verificationBaselines([later], [baseline]), [observation], "an earlier stage's baseline wins");
  assert.equal(hasVerificationBaseline(baselines, "npm  test"), true);
  assert.equal(hasVerificationBaseline(baselines, "npm run lint"), false);
  assert.equal(failureExcerpt({ stdout: "x".repeat(10) + "\n" + "FAILED a::b\n".repeat(3000), stderr: "" }).truncated, true);
});

test("a repeated baseline failure is waived only beside a passing verification command", () => {
  const comparison = compareCommandWithBaseline(baselines, result("npm test", 1, "FAILED tests/test_old.py::test_flaky - boom\n"), ["src/app.py"]);
  assert.equal(comparison?.status, "preexisting-only");
  assert.equal(compareCommandWithBaseline(baselines, result("npm test", 0), []), undefined, "a pass needs no comparison");
  assert.equal(compareCommandWithBaseline(baselines, result("npm run lint", 1), []), undefined, "a command without a baseline is not compared");

  const suite = { type: "local_command", commandLine: "npm test", exitCode: 1, timedOut: false, verificationRecipe: { status: "failed" }, baselineComparison: comparison };
  assert.equal(waivedVerificationCommands([baseline, suite]).size, 0, "no passing focused evidence, no waiver");
  const focused = { type: "local_command", commandLine: "python3 -m pytest tests/test_app.py", exitCode: 0, timedOut: false, verificationRecipe: { status: "passed" } };
  const waived = waivedVerificationCommands([baseline, suite, focused]);
  assert.deepEqual([...waived], ["npm test"]);
  assert.deepEqual(withoutWaivedCommands([baseline, suite, focused], waived), [focused], "the failing baseline run is waived with the command");
  // A later failure that is the item's own replaces the earlier waivable one.
  const later = { ...suite, baselineComparison: compareCommandWithBaseline(baselines, result("npm test", 1, "FAILED tests/test_old.py::test_flaky\nFAILED tests/test_app.py::test_new\n"), []) };
  assert.equal(waivedVerificationCommands([baseline, suite, focused, later]).size, 0);
  assert.match(baselineBlockDetail([suite, later])!, /introduced or touched: tests\/test_app\.py::test_new; 1 other failure/u);
  assert.match(baselineBlockDetail([suite])!, /already failed before the change \(tests\/test_old\.py::test_flaky\); a project test-suite repair item/u);
  assert.equal(baselineBlockDetail([focused]), null);
});

test("a round that writes before any check runs its unbaselined declared verification first", () => {
  const baseline = (commandLine: string) => ({ commandLine, exitCode: 1, timedOut: false, outputTruncated: false, failedTests: [], failureExcerpt: "" });
  const input = { deferredCommands: ["npm test", "npm run lint", "git status", "npm  test"], declaredCommands: ["npm test", "npm run lint"],
    baselines: [] as ReturnType<typeof baseline>[], runWrites: 0, isVerification: (command: string) => command !== "npm run lint" };
  assert.deepEqual(preWriteBaselineCommands(input), ["npm test"], "declared, verification, not yet baselined, once");
  assert.deepEqual(preWriteBaselineCommands({ ...input, baselines: [baseline("npm test")] }), [], "an existing baseline is not repeated");
  assert.deepEqual(preWriteBaselineCommands({ ...input, runWrites: 1 }), [], "after a write the parent is no longer clean");
  assert.deepEqual(preWriteBaselineCommands({ ...input, deferredCommands: [] }), []);
});

test("implement baselines: pre-existing unittest failures are ignored, new and touched failures block", () => {
  const command = "python3 -m unittest discover -s tests";
  const before = verificationBaselineObservation(result(command, 1, "ERROR: test_git (tests.test_repo.RepoTests.test_git)\nFAIL: test_doc (tests.test_docs.DocTests.test_doc)\n"));
  assert.equal(baselineObservationUnusable(before), null);
  const repeat = compareCommandWithBaseline([before], result(command, 1, "ERROR: test_git (tests.test_repo.RepoTests.test_git)\n"), ["roles/app/tasks/main.yml", "tests/test_app.py"]);
  assert.equal(repeat?.status, "preexisting-only");
  const added = compareCommandWithBaseline([before], result(command, 1, "ERROR: test_git (tests.test_repo.RepoTests.test_git)\nFAIL: test_new (tests.test_app.AppTests.test_new)\n"), ["tests/test_app.py"]);
  assert.equal(added?.status, "new-failures");
  assert.deepEqual(added?.newFailures, ["tests.test_app.AppTests.test_new"]);
  const touched = compareCommandWithBaseline([before], result(command, 1, "FAIL: test_doc (tests.test_docs.DocTests.test_doc)\n"), ["tests/test_docs.py"]);
  assert.equal(touched?.status, "new-failures", "a failure the item's own change now touches stays the item's to fix");
  assert.deepEqual(touched?.touchedFailures, ["tests.test_docs.DocTests.test_doc"]);
});

test("a baseline that timed out, was truncated or names no failing test falls back to blocking", () => {
  const command = "npm test";
  const timedOut = verificationBaselineObservation({ ...result(command, 1, "FAILED a::b\n"), exitCode: null, timedOut: true });
  const truncated = verificationBaselineObservation({ ...result(command, 1, "FAILED a::b\n"), outputTruncated: true });
  const unparsed = verificationBaselineObservation(result(command, 1, "Traceback (most recent call last):\nboom\n"));
  assert.match(baselineObservationUnusable(timedOut)!, /timed out/u);
  assert.match(baselineObservationUnusable(truncated)!, /truncated/u);
  assert.match(baselineObservationUnusable(unparsed)!, /could not be identified/u);
  assert.equal(baselineObservationUnusable(verificationBaselineObservation(result(command, 0))), null, "a passing baseline is usable");
  for (const before of [timedOut, truncated, unparsed]) {
    const comparison = compareCommandWithBaseline([before], result(command, 1, "FAILED a::b\n"), []);
    assert.equal(comparison?.status, "unknown");
    const suite = { type: "local_command", commandLine: command, exitCode: 1, timedOut: false, verificationRecipe: { status: "failed" }, baselineComparison: comparison };
    const focused = { type: "local_command", commandLine: "node --test a.test.ts", exitCode: 0, timedOut: false, verificationRecipe: { status: "passed" } };
    assert.equal(waivedVerificationCommands([suite, focused]).size, 0, "nothing is waived without a usable baseline");
  }
});

test("cut output still gives a usable baseline when every failure line was kept across the full stream", () => {
  const command = "python3 -m unittest discover -s tests";
  const cut = "...[middle truncated]...\nRan 900 tests\nFAILED (errors=2)\n";
  const kept = { text: "ERROR: test_git (tests.test_repo.RepoTests.test_git)\nFAIL: test_doc (tests.test_docs.DocTests.test_doc)", overflowed: false };
  const before = verificationBaselineObservation({ ...result(command, 1, cut), outputTruncated: true, failureLines: kept });
  assert.equal(baselineObservationUnusable(before), null);
  assert.deepEqual(before.failedTests, ["tests.test_docs.DocTests.test_doc", "tests.test_repo.RepoTests.test_git"]);
  const repeat = compareCommandWithBaseline([before], { ...result(command, 1, cut), outputTruncated: true, failureLines: kept }, ["tests/test_app.py"]);
  assert.equal(repeat?.status, "preexisting-only");
  const added = compareCommandWithBaseline([before], { ...result(command, 1, cut), outputTruncated: true,
    failureLines: { text: `${kept.text}\nFAIL: test_new (tests.test_app.AppTests.test_new)`, overflowed: false } }, ["tests/test_app.py"]);
  assert.equal(added?.status, "new-failures");
  const overflowed = verificationBaselineObservation({ ...result(command, 1, cut), outputTruncated: true, failureLines: { ...kept, overflowed: true } });
  assert.match(baselineObservationUnusable(overflowed)!, /truncated/u, "only an overflowed failure list makes the baseline unusable");
  const lostCandidate = compareCommandWithBaseline([before], { ...result(command, 1, cut), outputTruncated: true }, []);
  assert.equal(lostCandidate?.status, "unknown", "cut output without kept failure lines still cannot be compared");
});

test("an implement round that writes first baselines its required checks even when it did not request them", () => {
  const required = ["python3 -m unittest discover -s tests"];
  assert.deepEqual(preWriteBaselineCommands({ deferredCommands: [...[], ...required], declaredCommands: required, baselines: [], runWrites: 0, isVerification: () => true }), required);
  assert.deepEqual(preWriteBaselineCommands({ deferredCommands: ["git diff --check", ...required], declaredCommands: required, baselines: [], runWrites: 2, isVerification: () => true }), [],
    "a run that already wrote has no clean workspace left to baseline");
});

test("only prepared source-changing executor stages baseline, and only baseline or pre-existing failures skip the failure path", () => {
  assert.equal(implementStageRecordsBaseline(true, { sourceChanges: true }, "executor"), true);
  assert.equal(implementStageRecordsBaseline(false, { sourceChanges: true }, "executor"), false);
  assert.equal(implementStageRecordsBaseline(true, { sourceChanges: false }, "executor"), false);
  assert.equal(implementStageRecordsBaseline(true, { sourceChanges: true }, "verifier"), false);
  const before = verificationBaselineObservation(result("npm test", 1, "FAILED a::b\n"));
  assert.equal(failureLeftToBaselineGate(before, undefined), true);
  assert.equal(failureLeftToBaselineGate(undefined, compareCommandWithBaseline([before], result("npm test", 1, "FAILED a::b\n"), ["src/x.ts"])), true);
  assert.equal(failureLeftToBaselineGate(undefined, compareCommandWithBaseline([before], result("npm test", 1, "FAILED a::b\nFAILED c::d\n"), [])), false);
  assert.equal(failureLeftToBaselineGate(undefined, undefined), false);
  const receipt = unusableBaselineReceipt("npm test", { ...before, timedOut: true }, "db://artifact/2");
  assert.equal(receipt.actionType, "verification_baseline_unusable");
  assert.match(receipt.summary, /timed out\); its later failures block as before/u);
});

test("a reused failing command keeps its pre-existing verdict, so the gate still waives it and the agent is told", () => {
  const command = "npm test";
  const before = verificationBaselineObservation(result(command, 1, "FAILED tests/test_old.py::test_flaky - boom\n"));
  const comparison = compareCommandWithBaseline([before], result(command, 1, "FAILED tests/test_old.py::test_flaky - boom\n"), ["docs/a.md"]);
  assert.equal(comparison?.status, "preexisting-only");
  const earlier = [{ type: "local_command", commandLine: command, exitCode: 1, timedOut: false, baselineObservation: before },
    { type: "local_command", commandLine: command, exitCode: 1, timedOut: false, verificationRecipe: { status: "failed" }, baselineComparison: comparison }];
  assert.equal(priorBaselineComparison(earlier, "npm  test"), comparison);
  const reused = { type: "local_command_reused", commandLine: command, exitCode: 1, timedOut: false, verificationRecipe: { status: "failed" }, ...reusedBaselineVerdict(earlier, command) };
  const focused = { type: "local_command", commandLine: "node --test a.test.ts", exitCode: 0, timedOut: false, verificationRecipe: { status: "passed" } };
  assert.ok(waivedVerificationCommands([...earlier, reused, focused]).has("npm test"), "the reused result does not undo the waiver");
  const [note] = preexistingFailureNotes("implementation-agent", command, comparison);
  assert.match(note!.summary, /already failed on the baseline.*not this item's/su);
  assert.deepEqual(preexistingFailureNotes("implementation-agent", command, undefined), []);
  assert.deepEqual(reusedBaselineVerdict([], command), {});
});
