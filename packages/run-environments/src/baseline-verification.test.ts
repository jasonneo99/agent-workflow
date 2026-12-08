import assert from "node:assert/strict";
import test from "node:test";

import { compareWithBaseline, createFailureLineCollector, failedTestIds, failureFingerprint, mergeFailureLines } from "./baseline-verification.js";

const nodeSpec = (failures: string[]) => [
  "▶ suite", ...failures.map(name => `  ✖ ${name} (1.2ms)`), "  ✔ passes (0.3ms)", "ℹ tests 3", `ℹ fail ${failures.length}`,
  "", "✖ failing tests:", "", ...failures.map(name => `test at src/example.test.js:1:1\n✖ ${name} (1.2ms)`)
].join("\n");

test("failing tests are identified for node --test, unittest and pytest", () => {
  assert.deepEqual(failedTestIds(nodeSpec(["adds numbers", "rejects bad input"])), ["adds numbers", "rejects bad input"]);
  assert.deepEqual(failedTestIds("TAP version 13\nnot ok 1 - adds numbers\nok 2 - passes\nnot ok 3 - todo thing # TODO later\n"), ["adds numbers"]);
  assert.deepEqual(failedTestIds("FAIL: test_add (tests.test_math.MathTest.test_add)\nERROR: test_io (tests.test_io.IoTest)\n"),
    ["tests.test_io.IoTest.test_io", "tests.test_math.MathTest.test_add"]);
  assert.deepEqual(failedTestIds("FAILED tests/test_math.py::test_add - AssertionError\nERROR tests/test_io.py::test_read\n"),
    ["tests/test_io.py::test_read", "tests/test_math.py::test_add"]);
  assert.deepEqual(failedTestIds("all good\n"), []);
});

test("only new failures, or failures in touched files, belong to the item", () => {
  const baseline = { exitCode: 1, output: "FAILED tests/test_a.py::test_old - boom\n" };
  const same = compareWithBaseline({ baseline, candidate: { exitCode: 1, output: "FAILED tests/test_a.py::test_old - boom\n" }, touchedFiles: ["src/b.py"] });
  assert.equal(same.status, "preexisting-only");
  assert.deepEqual(same.preexisting, ["tests/test_a.py::test_old"]);

  const added = compareWithBaseline({ baseline, candidate: { exitCode: 1, output: "FAILED tests/test_a.py::test_old\nFAILED tests/test_b.py::test_new\n" }, touchedFiles: ["src/b.py"] });
  assert.equal(added.status, "new-failures");
  assert.deepEqual(added.newFailures, ["tests/test_b.py::test_new"]);
  assert.deepEqual(added.preexisting, ["tests/test_a.py::test_old"]);

  const touched = compareWithBaseline({ baseline, candidate: { exitCode: 1, output: "FAILED tests/test_a.py::test_old\n" }, touchedFiles: ["tests/test_a.py"] });
  assert.equal(touched.status, "new-failures");
  assert.deepEqual(touched.touchedFailures, ["tests/test_a.py::test_old"]);
});

test("anything that cannot be compared exactly stays an item failure", () => {
  const failing = { exitCode: 1, output: "FAILED tests/test_a.py::test_old\n" };
  assert.equal(compareWithBaseline({ candidate: failing, touchedFiles: [] }).status, "unknown");
  assert.equal(compareWithBaseline({ baseline: failing, candidate: { ...failing, timedOut: true }, touchedFiles: [] }).status, "unknown");
  assert.equal(compareWithBaseline({ baseline: { ...failing, outputTruncated: true }, candidate: failing, touchedFiles: [] }).status, "unknown");
  assert.equal(compareWithBaseline({ baseline: failing, candidate: { exitCode: 1, output: "Segmentation fault\n" }, touchedFiles: [] }).status, "unknown");
  assert.equal(compareWithBaseline({ baseline: { exitCode: 0, output: "" }, candidate: failing, touchedFiles: [] }).status, "new-failures");
  assert.equal(compareWithBaseline({ baseline: failing, candidate: { exitCode: 0, output: "" }, touchedFiles: [] }).status, "passed");
});

test("failure fingerprints ignore order", () => {
  assert.equal(failureFingerprint("npm test", ["b", "a"]), failureFingerprint("npm test", ["a", "b"]));
  assert.notEqual(failureFingerprint("npm test", ["a"]), failureFingerprint("npm run test", ["a"]));
});

test("the failure-line collector keeps every failing test line across chunk boundaries, and says when its own list overflowed", () => {
  const collector = createFailureLineCollector(200);
  collector.append("test_ok (tests.test_a.A.test_ok) ... ok\nERROR: test_git (tests.te");
  collector.append("st_repo.RepoTests.test_git)\r\n" + "x".repeat(10_000) + "\n");
  collector.append("FAIL: test_doc (tests.test_docs.DocTests.test_doc)");
  const kept = collector.result();
  assert.equal(kept.overflowed, false);
  assert.deepEqual(failedTestIds(kept.text), ["tests.test_docs.DocTests.test_doc", "tests.test_repo.RepoTests.test_git"]);
  const small = createFailureLineCollector(60);
  for (let index = 0; index < 5; index++) small.append(`FAILED tests/test_${index}.py::test_case - boom\n`);
  const overflowed = small.result();
  assert.equal(overflowed.overflowed, true, "a list that no longer fits is reported, never silently shortened");
  assert.deepEqual(mergeFailureLines(kept, overflowed).overflowed, true);
  assert.equal(mergeFailureLines(kept, { text: "", overflowed: false }).text, kept.text);
});
