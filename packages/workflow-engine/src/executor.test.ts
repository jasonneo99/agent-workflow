import assert from "node:assert/strict";
import test from "node:test";
import { continuationBackoff, continuationResumeReceipt } from "./action-result-continuation.js";
import { missingRepairVerifierCommands, repairVerifierNeedsCheckpoint } from "./executor.js";

test("independent candidate tests are scheduled when the review omits actions, without authorizing other commands or repeats", () => {
  const command = "python3 -m unittest discover -s tests -p test_example.py -v";
  const files = ["src/example.py", "tests/test_example.py"];
  const project = projectConfigSchema.parse({ project: { name: "Synthetic repair" }, execution: { repair_commits: { enabled: true, stages: ["repair"] } },
    actions: { allowed_commands: [command], allowed_write_paths: [], verification_recipes: [{ source_paths: files, test_paths: [files[1]], commands: [command], output_paths: [] }] } });
  assert.deepEqual(missingRepairVerifierCommands(project, true, files, [], []), [command]);
  assert.deepEqual(project.actions.allowed_write_paths, [], "scheduling tests adds no verifier writes");
  assert.deepEqual(missingRepairVerifierCommands(project, true, files, [command], []), []);
  for (const exitCode of [0, 1]) assert.deepEqual(missingRepairVerifierCommands(project, true, files, [], [{ commandLine: command, exitCode }]), [], "never replay an observed test");
  assert.deepEqual(missingRepairVerifierCommands(project, false, files, [], []), []);
  assert.deepEqual(missingRepairVerifierCommands(project, true, undefined, [], []), []);
  assert.deepEqual(missingRepairVerifierCommands(project, true, [files[0]!], [], []), [command], "unchanged regression tests still run for a changed source file");
  assert.deepEqual(missingRepairVerifierCommands(project, true, ["src/unrelated.py"], [], []), []);
  assert.deepEqual(missingRepairVerifierCommands({ ...project, actions: { ...project.actions, verification_recipes: undefined } }, true, files, [], []), []);
  assert.deepEqual(missingRepairVerifierCommands({ ...project, actions: { ...project.actions, allowed_commands: [] } }, true, files, [], []), []);
  assert.deepEqual(missingRepairVerifierCommands({ ...project, execution: { ...project.execution, repair_commits: { enabled: false, stages: ["repair"] } } }, true, files, [], []), []);
});

test("repair checkpoint requirements preserve separate review and release workflows", () => {
  const project = projectConfigSchema.parse({ project: { name: "Synthetic repair" }, execution: { repair_commits: { enabled: true, stages: ["repair"] } } });
  for (const id of ["ship-release", "review-pr", "queue-revision-verification", "partner-recovery-test-engineer"])
    assert.equal(repairVerifierNeedsCheckpoint(project, true, id, false), false, id);
  for (const id of ["repair-blocked-item", "partner-repair-implementation-agent"])
    assert.equal(repairVerifierNeedsCheckpoint(project, true, id, false), true, "explicit repair flows cannot omit their candidate");
  assert.equal(repairVerifierNeedsCheckpoint(project, true, "build-feature", true), true, "other workflows still verify a produced candidate");
  assert.equal(repairVerifierNeedsCheckpoint(project, false, "repair-blocked-item", true), false);
  assert.equal(repairVerifierNeedsCheckpoint({ ...project, execution: { ...project.execution, repair_commits: { enabled: false, stages: ["repair"] } } }, true, "repair-blocked-item", true), false);
});

test("checkpoint round trip returns final successful evidence and pending work to the provider", () => {
  const action = { commandLine: "git diff -- src/example.ts", artifactUri: "db://synthetic/final", exitCode: 0, timedOut: false, outputPreview: "final diagnostic result" };
  const pendingOutput = { outcome: "completed", summary: "Implementation pending", artifact: {}, requestedCommands: [action.commandLine] };
  const saved = JSON.parse(JSON.stringify({ round: 1, actionResults: [action], pendingOutput }));
  const receipt = continuationResumeReceipt("implementation-agent", saved, saved.actionResults);
  const restored = JSON.parse(receipt.summary.slice(receipt.summary.indexOf("\n") + 1));
  assert.deepEqual(restored.actionResults, [action]);
  assert.deepEqual(restored.pendingOutput, pendingOutput);
  assert.match(receipt.summary, /unfinished/);
  assert.match(receipt.summary, /not a completed stage/);
  assert.match(receipt.summary, /not.*repeat executed actions/);
});

test("reused command observations preserve unchanged-progress backoff", () => {
  const action = { commandLine: "git diff -- src/example.ts", artifactUri: "db://synthetic/final", exitCode: 0, timedOut: false };
  const initial = continuationBackoff({}, [action]);
  const repeated = continuationBackoff(initial, [action, { ...action, type: "local_command_reused", reuseArtifactUri: "db://synthetic/reuse" }]);
  assert.equal(repeated.progressFingerprint, initial.progressFingerprint);
  assert.equal(repeated.delaySeconds, 10);
});
import {
  COMMAND_FAILURE_ERROR_OUTPUT_MAX_CHARS,
  COMMAND_FAILURE_ERROR_OUTPUT_MAX_LINES,
  VERIFY_COMMAND_RETRY_BUDGET_DEFAULT,
  VERIFY_COMMAND_RETRY_BUDGET_MAX,
  actionIdempotencyKey,
  applyCurrentAutoApprovalThreshold,
  attributeVerifyFailure,
  buildBoundedReactLoopReceiptContent,
  boundedProjectFileSearch,
  boundedProjectFileSearchResult,
  MAX_SEARCH_INSPECTED_ENTRIES,
  projectSearchTerms,
  commandFailureEligibleForVerifyRetry,
  commandFailureIsDiagnosticEvidence,
  commandFailurePrecedesGovernedWrites,
  diffGitFootprint,
  extractVerifyFailureFiles,
  commandFailureHeadline,
  formatCommandFailureEvidence,
  isInternalWorkflowReceiptWrite,
  npmPreflightDiagnostic,
  parseGitStatusPorcelain,
  shouldContinuePlanningDeliverableGap,
  shouldRetryWeakFallbackBlock,
  snapshotGitStatus,
  truncateCommandOutputForError,
  commandOutputEvidence,
  verifyRetryBudgetFromEnv
} from "./executor.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runExecutorApprovalGate } from "./executor.js";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { readFileSync } from "node:fs";
import { fileWriteRejectionRecovered, isRecoverableFileMutationFailure } from "./file-mutation-retry.js";

test("bounded project search locates paths without exposing secret files", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentflow-search-"));
  try {
    mkdirSync(join(root, "src", "terminal"), { recursive: true });
    writeFileSync(join(root, "src", "terminal", "TerminalView.swift"), "safe");
    writeFileSync(join(root, "terminal.env"), "secret");
    assert.deepEqual(await boundedProjectFileSearch(root, "terminal view"), ["src/terminal/TerminalView.swift"]);
    assert.deepEqual(await boundedProjectFileSearch(root, "terminal"), ["src/terminal/TerminalView.swift"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime artifact volume cannot starve source discovery and budget exhaustion is explicit", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentflow-search-budget-"));
  try {
    mkdirSync(join(root, ".agent-workflow", "receipts"), { recursive: true });
    for (let i = 0; i <= MAX_SEARCH_INSPECTED_ENTRIES; i++) writeFileSync(join(root, ".agent-workflow", "receipts", `${i}.json`), "{}");
    mkdirSync(join(root, "packages", "storage", "src"), { recursive: true });
    writeFileSync(join(root, "packages", "storage", "src", "postgres.ts"), "export {};");
    const found = await boundedProjectFileSearchResult(root, "postgres");
    assert.deepEqual(found.matches, ["packages/storage/src/postgres.ts"]);
    assert.equal(found.truncated, true);
    assert.equal(found.inspected, MAX_SEARCH_INSPECTED_ENTRIES);
    const missing = await boundedProjectFileSearchResult(root, "absent");
    assert.deepEqual(missing.matches, []);
    assert.equal(missing.truncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prose search queries match paths and a mid-size repository is searched whole", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentflow-search-prose-"));
  try {
    mkdirSync(join(root, "apps", "Desktop", "vendor"), { recursive: true });
    for (let i = 0; i < 3000; i++) writeFileSync(join(root, "apps", "Desktop", "vendor", `asset-${i}.js`), "");
    mkdirSync(join(root, "apps", "Native"), { recursive: true });
    writeFileSync(join(root, "apps", "Native", "chat_development_controls.py"), "");
    writeFileSync(join(root, "apps", "Native", "chat_render.py"), "");
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "test_chat_development_refresh_gate.py"), "");
    assert.deepEqual(projectSearchTerms("apps/Native/**/chat*.py (maximum 20 paths)"), ["apps", "native", "chat", ".py"]);
    const glob = await boundedProjectFileSearchResult(root, "apps/Native/**/chat*.py (maximum 20 paths)");
    assert.deepEqual(glob.matches, ["apps/Native/chat_render.py", "apps/Native/chat_development_controls.py"]);
    assert.equal(glob.truncated, false, "3000 vendor entries no longer exhaust the search budget");
    const prose = await boundedProjectFileSearchResult(root, "tests filenames containing chat or development, maximum 40 matches");
    assert.deepEqual(prose.matches, ["tests/test_chat_development_refresh_gate.py"]);
    const closest = await boundedProjectFileSearchResult(root, "native chat development workshop");
    assert.equal(closest.partial, true);
    assert.equal(closest.matches[0], "apps/Native/chat_development_controls.py");
    assert.deepEqual((await boundedProjectFileSearchResult(root, "absent")).matches, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("active workers adopt only the current project auto-approval threshold", () => {
  const snapshot = projectConfigSchema.parse({ project: { name: "snapshot", autonomy: 2 }, actions: { auto_approve_max_risk: "none", allowed_write_paths: ["docs/**"] } });
  const current = projectConfigSchema.parse({ project: { name: "current", autonomy: 3 }, actions: { auto_approve_max_risk: "medium", allowed_write_paths: ["src/**"] } });
  const effective = applyCurrentAutoApprovalThreshold(snapshot, current, {});
  assert.equal(effective.actions.auto_approve_max_risk, "medium");
  assert.deepEqual(effective.actions.allowed_write_paths, ["docs/**"]);
  assert.equal(effective.project.autonomy, 2);
});

test("supervised worker approval autopilot applies before the first action blocks", () => {
  const snapshot = projectConfigSchema.parse({ project: { name: "snapshot", autonomy: 2 }, actions: { auto_approve_max_risk: "none" } });
  const current = projectConfigSchema.parse({ project: { name: "current", autonomy: 2 }, actions: { auto_approve_max_risk: "none" } });
  const effective = applyCurrentAutoApprovalThreshold(snapshot, current, {
    AGENTFLOW_APPROVAL_AUTOPILOT: "on",
    AGENTFLOW_APPROVAL_AUTOPILOT_MAX_RISK: "medium"
  });
  assert.equal(effective.actions.auto_approve_max_risk, "medium");
});

test("explicitly disabled worker approval autopilot overrides a project threshold", () => {
  const snapshot = projectConfigSchema.parse({ project: { name: "snapshot", autonomy: 2 }, actions: { auto_approve_max_risk: "medium" } });
  const current = projectConfigSchema.parse({ project: { name: "current", autonomy: 2 }, actions: { auto_approve_max_risk: "medium" } });
  const effective = applyCurrentAutoApprovalThreshold(snapshot, current, {
    AGENTFLOW_APPROVAL_AUTOPILOT: "off",
    AGENTFLOW_APPROVAL_AUTOPILOT_MAX_RISK: "medium"
  });
  assert.equal(effective.actions.auto_approve_max_risk, "none");
});

test("workers recover expired leases before claiming new work", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /runWorkerOnce[\s\S]+requeueExpiredWorkflowTaskLeases[\s\S]+claimNextWorkflowTask/u);
  assert.match(source, /projectRootUri: options\?\.projectRootUri/u);
  assert.match(source, /recoverExpiredLeases: false/u);
});

test("stopping workers do not claim the remainder of an active batch", () => {
  const source = ["./executor.ts", "./worker-watch.ts"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  assert.match(source, /for \(let i = 0; i < safeLimit; i \+= 1\) \{\s+if \(options\?\.shouldStop\?\.\(\)\) break;\s+const task = await claimNextWorkflowTask/u);
  assert.match(source, /shouldStop: input\.shouldStop/u);
});

test("workers serialize only writes to the same project-relative file resource", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  const fileActions = readFileSync(new URL("./stage-file-actions.ts", import.meta.url), "utf8");
  assert.match(fileActions, /withProjectExecutionLock\([\s\S]+resource: `file:\$\{fileWrite\.path\.replace/u);
  assert.match(fileActions, /executeAllowedFileMutation\([\s\S]+expectedHash/u);
  assert.match(source, /commandSerializationResource\(commandLine, localProjectRootUri\)/u);
});

test("worker provider capabilities flow into durable queue claims", () => {
  const source = ["./executor.ts", "./worker-watch.ts"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  assert.match(source, /providerIds\?: string\[\]/u);
  assert.match(source, /defaultProviderId\?: string/u);
  assert.match(source, /workerPlatform\?: NodeJS\.Platform/u);
  assert.match(source, /claimNextWorkflowTask\(\{[\s\S]+excludedProjectRootUris/u);
  assert.match(source, /providerIds: providerIds \? \[\.\.\.providerIds\] : undefined/u);
  assert.match(source, /options\.providerIds\.splice\([\s\S]+providerId !== attemptedProviderId/u);
  assert.match(source, /providerIds\.delete\(failure\.providerId\)[\s\S]+quarantinedProviders\.set/u);
  assert.match(source, /recoverProvider\(providerId\)[\s\S]+providerIds\.add\(providerId\)/u);
});

test("workers release tasks for unavailable host checkouts and stop reclaiming them", () => {
  const source = ["./executor.ts", "./worker-watch.ts"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  assert.match(source, /projectResolution\.localPathExists[\s\S]+unavailableProjectRootUris\?\.add[\s\S]+requeueClaimedWorkflowTask\(\{taskId: task\.taskId, runId: task\.runId,[\s\S]+workerId: task\.workerId!, fencingToken: task\.fencingToken\}\)[\s\S]+if \(!released\) continue;[\s\S]+worker_project_unavailable/u);
  assert.match(source, /const unavailableProjectRootUris = new Set<string>\(\)[\s\S]+unavailableProjectRootUris/u);
});

test("diagnostic stages retain failing commands as evidence while execution gates fail closed", () => {
  assert.equal(commandFailureIsDiagnosticEvidence({ type: "planner" }), true);
  assert.equal(commandFailureIsDiagnosticEvidence({ type: "react" }), true);
  assert.equal(commandFailureIsDiagnosticEvidence({ type: "executor" }), false);
  assert.equal(commandFailureIsDiagnosticEvidence({ type: "verifier" }), false);
});

test("executor baseline failures may precede governed writes but not empty implementations", () => {
  assert.equal(commandFailurePrecedesGovernedWrites({ type: "executor" }, { requestedFileWrites: [{ path: "src/fix.ts", content: "fixed\n" }] }), true);
  assert.equal(commandFailurePrecedesGovernedWrites({ type: "executor" }, { requestedFileWrites: [] }), false);
  assert.equal(commandFailurePrecedesGovernedWrites({ type: "verifier" }, { requestedFileWrites: [{ path: "src/fix.ts", content: "fixed\n" }] }), false);
});

test("action idempotency keys are stable for the same normalized action", () => {
  const base = {
    taskId: "task-1",
    stageId: "verify",
    agentId: "test-engineer",
    actionType: "local_command",
    target: "npm   test",
    payload: "npm   test",
    normalizePayload: true
  };

  assert.equal(
    actionIdempotencyKey(base),
    actionIdempotencyKey({ ...base, target: "npm test", payload: "npm test" })
  );
});

test("action idempotency keys change when the payload changes", () => {
  const base = {
    taskId: "task-1",
    stageId: "document",
    agentId: "docs-maintainer",
    actionType: "file_write",
    target: ".agent-workflow/notes/summary.md",
    payload: "first version"
  };

  assert.notEqual(
    actionIdempotencyKey(base),
    actionIdempotencyKey({ ...base, payload: "second version" })
  );
});

test("weak local fallback blockers require one primary-provider retry", () => {
  assert.equal(shouldRetryWeakFallbackBlock({
    fallbackUsed: true,
    actualProviderId: "local",
    output: { outcome: "blocked", blockedReason: "Missing project context and working tree details.", summary: "Cannot continue.", artifact: {} },
    qualityReasons: ["no concrete findings"]
  }), true);
  assert.equal(shouldRetryWeakFallbackBlock({
    fallbackUsed: false,
    actualProviderId: "codex-cli",
    output: { outcome: "blocked", blockedReason: "Deployment approval is required.", summary: "Await approval.", artifact: {} },
    qualityReasons: []
  }), false);
  assert.equal(shouldRetryWeakFallbackBlock({
    fallbackUsed: true,
    actualProviderId: "local",
    output: { outcome: "completed", summary: "Review completed with concrete evidence.", artifact: {} },
    qualityReasons: []
  }), false);
});

test("planning stages treat missing requested deliverables as implementation scope", () => {
  assert.equal(shouldContinuePlanningDeliverableGap({
    stageId: "orient",
    output: { outcome: "blocked", blockedReason: "Missing project map and memory records", summary: "The requested architecture details are not present.", artifact: {} }
  }), true);
  assert.equal(shouldContinuePlanningDeliverableGap({
    stageId: "plan",
    output: { outcome: "blocked", blockedReason: "Deployment approval is required", summary: "Waiting for approval.", artifact: {} }
  }), false);
  assert.equal(shouldContinuePlanningDeliverableGap({
    stageId: "implement",
    output: { outcome: "blocked", blockedReason: "Missing implementation", summary: "No product files exist.", artifact: {} }
  }), false);
  assert.equal(shouldContinuePlanningDeliverableGap({
    stageId: "plan",
    output: { outcome: "blocked", blockedReason: "Final implementation scoping is blocked on native source references.", summary: "The terminal overlay contract is reconciled.", artifact: {} }
  }), true);
  assert.equal(shouldContinuePlanningDeliverableGap({
    stageId: "plan",
    output: { outcome: "blocked", blockedReason: "The owner must choose a deployment target.", summary: "A user decision is required.", artifact: {} }
  }), false);
});

test("only bounded internal receipt files bypass external-action approval", () => {
  assert.equal(isInternalWorkflowReceiptWrite(".agent-workflow/receipts/run.md"), true);
  assert.equal(isInternalWorkflowReceiptWrite("./.agent-workflow/receipts/run.json"), true);
  assert.equal(isInternalWorkflowReceiptWrite(".agent-workflow/receipts/../project.yaml"), false);
  assert.equal(isInternalWorkflowReceiptWrite(".agent-workflow/tuning/agent-notes.md"), false);
  assert.equal(isInternalWorkflowReceiptWrite("src/index.ts"), false);
});

test("bounded ReAct loop receipts capture action, policy, result, and stop reason", () => {
  const receipt = buildBoundedReactLoopReceiptContent({
    task: {
      runId: "run-1",
      taskId: "task-1",
      workflowId: "debug-failure",
      workflowTask: "Fix a failed test.",
      stageId: "reproduce",
      stageGoal: "Reproduce the failure.",
      agentId: "ci-debugger"
    },
    stagePattern: {
      type: "react",
      maxIterations: 3,
      requiresVerifier: true,
      promotionGate: "evaluation",
      stopConditions: ["test reproduced", "max iterations reached"]
    },
    iteration: 2,
    totalRequestedActions: 2,
    actionType: "local_command",
    target: "npm test",
    payloadHash: "hash-1",
    policyDecision: {
      status: "allowed",
      approvalRequired: false,
      allowedByPolicy: true
    },
    resultReceipt: {
      status: "completed",
      exitCode: 0,
      artifactUri: "db://artifacts/1"
    }
  });

  assert.equal(receipt.kind, "agentflow_bounded_react_loop_receipt");
  assert.equal(receipt.workflowId, "debug-failure");
  assert.equal(receipt.stageId, "reproduce");
  assert.equal(receipt.iteration, 2);
  assert.equal(receipt.maxIterations, 3);
  assert.equal(receipt.overBudget, false);
  assert.equal(receipt.stopReason, "provider_returned_no_more_actions");
  assert.deepEqual(receipt.actionRequested, {
    type: "local_command",
    target: "npm test",
    payloadHash: "hash-1"
  });
  assert.deepEqual(receipt.policyDecision, {
    status: "allowed",
    approvalRequired: false,
    allowedByPolicy: true
  });
  assert.deepEqual(receipt.resultReceipt, {
    status: "completed",
    exitCode: 0,
    artifactUri: "db://artifacts/1"
  });
});

test("bounded ReAct loop receipts mark actions beyond max iterations", () => {
  const receipt = buildBoundedReactLoopReceiptContent({
    task: {
      runId: "run-1",
      taskId: "task-1",
      workflowId: "wide-open-automation",
      workflowTask: "Run trusted automation.",
      stageId: "execute",
      stageGoal: "Complete the configured task.",
      agentId: "auto-wide-open-executor"
    },
    stagePattern: {
      type: "react",
      maxIterations: 1,
      requiresVerifier: true,
      promotionGate: "policy",
      stopConditions: []
    },
    iteration: 2,
    totalRequestedActions: 2,
    actionType: "file_write",
    target: ".agent-workflow/notes/result.md",
    payloadHash: "hash-2",
    policyDecision: {
      status: "auto_approved_by_rule"
    },
    resultReceipt: {
      status: "completed"
    }
  });

  assert.equal(receipt.overBudget, true);
  assert.equal(receipt.stopReason, "max_iterations_exceeded");
});

const executorTarget = `ssh-exact-revision/typecheck@sharedHost#${"a".repeat(40)}:/registered/root`;

function approvalProject(withRule = false) {
  return projectConfigSchema.parse({
    project: { name: "agent-workflow" },
    policies: { require_approval_for_external_actions: true },
    actions: { approval_rules: withRule ? [{ id: "exact-remote", action_type: "executor_adapter", target: executorTarget, effect: "auto_execute" }] : [] }
  });
}

test("pending executor approval prevents remote execution", async () => {
  let executions = 0;
  const result = await runExecutorApprovalGate({ project: approvalProject(), target: executorTarget, approved: false, execute: async () => ++executions });
  assert.equal(result.status, "pending");
  assert.equal(executions, 0);
});

test("approved executor approval executes once", async () => {
  let executions = 0;
  const result = await runExecutorApprovalGate({ project: approvalProject(), target: executorTarget, approved: true, execute: async () => ++executions });
  assert.equal(result.status, "executed");
  assert.equal(executions, 1);
});

test("narrow recurring executor rule executes only its exact target", async () => {
  let executions = 0;
  const project = approvalProject(true);
  const exact = await runExecutorApprovalGate({ project, target: executorTarget, approved: false, execute: async () => ++executions });
  const different = await runExecutorApprovalGate({ project, target: executorTarget.replace("typecheck", "test"), approved: false, execute: async () => ++executions });
  assert.equal(exact.status, "executed");
  assert.equal(different.status, "pending");
  assert.equal(executions, 1);
});

test("command output truncation caps lines and chars for error paths", () => {
  const manyLines = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const truncated = truncateCommandOutputForError(manyLines);
  assert.equal(truncated.split("\n").length, COMMAND_FAILURE_ERROR_OUTPUT_MAX_LINES + 1);
  assert.match(truncated, /head and tail of 50 lines/);
  assert.ok(truncated.startsWith("line 0"));
  assert.ok(truncated.endsWith("line 49"));
  assert.equal(truncateCommandOutputForError("a\nb"), "a\nb");
  const longLine = "x".repeat(COMMAND_FAILURE_ERROR_OUTPUT_MAX_CHARS + 100);
  const charTruncated = truncateCommandOutputForError(longLine);
  assert.ok(charTruncated.length < COMMAND_FAILURE_ERROR_OUTPUT_MAX_CHARS + 100);
  assert.match(charTruncated, /head and tail/);
  assert.ok(charTruncated.length <= COMMAND_FAILURE_ERROR_OUTPUT_MAX_CHARS);
  const evidence = truncateCommandOutputForError("START\n" + "noise\n".repeat(1000) + "tests 788; fail 0; database removed=true", 80, 4000);
  assert.ok(evidence.startsWith("START"));
  assert.ok(evidence.endsWith("tests 788; fail 0; database removed=true"));
  const singleLine = truncateCommandOutputForError("START" + "x".repeat(9000) + "FINAL_RESULT", 80, 4000);
  assert.ok(singleLine.startsWith("START"));
  assert.ok(singleLine.endsWith("FINAL_RESULT"));
});

test("successful command evidence preserves stdout diagnostics and stderr test summaries", () => {
  const combined = commandOutputEvidence(
    '{"status":"awaiting_approval"}',
    "native harness passed\n----------------------------------------------------------------------\nRan 1001 tests in 39.692s\n\nOK (skipped=6)"
  );
  const preview = truncateCommandOutputForError(combined, 80, 4000);
  assert.match(preview, /awaiting_approval/);
  assert.match(preview, /native harness passed/);
  assert.match(preview, /Ran 1001 tests/);
  assert.match(preview, /OK \(skipped=6\)/);
});

test("command failure evidence is self-diagnosing", () => {
  const evidence = formatCommandFailureEvidence({
    commandLine: "npm run typecheck",
    exitCode: 2,
    timedOut: false,
    stdout: "",
    stderr: "error TS2835: Relative import paths need explicit file extensions"
  });
  assert.match(evidence, /npm run typecheck/);
  assert.match(evidence, /exited with code 2/);
  assert.match(evidence, /TS2835/);
  const empty = formatCommandFailureEvidence({
    commandLine: "npm test",
    exitCode: 1,
    timedOut: false,
    stdout: "  ",
    stderr: ""
  });
  assert.match(empty, /produced no output/);
  const timedOut = formatCommandFailureEvidence({
    commandLine: "sleep 999",
    exitCode: null,
    timedOut: true,
    stdout: "",
    stderr: ""
  });
  assert.match(timedOut, /timed out/);
});

test("a passing command refused for skipped tests says so", () => {
  const skipped = {
    commandLine: "python3 -m unittest discover -s tests", exitCode: 0, timedOut: false,
    stdout: "synthetic test output", stderr: "Ran 742 tests in 24.1s\n\nOK (skipped=4)",
    verificationRecipe: { status: "failed" as const, cases: 742, passed: 738, skipped: 4,
      reason: "Required tests must execute and pass with zero skips and the declared collection size." }
  };
  assert.equal(commandFailureHeadline(skipped),
    "Requested command finished, but its tests were not accepted: python3 -m unittest discover -s tests");
  const evidence = formatCommandFailureEvidence(skipped);
  assert.match(evidence, /exited with code 0, but was not accepted\. Tests: 742 found, 738 passed, 4 skipped\. Required tests must execute and pass with zero skips/);
  assert.ok(evidence.indexOf("4 skipped") < evidence.indexOf("synthetic test output"));
  assert.match(formatCommandFailureEvidence({ ...skipped, verificationRecipe: { status: "failed", cases: null, passed: null, skipped: null, reason: null } }),
    /was not accepted\. The test result could not be confirmed\.\n/);
  // A real failure keeps its wording, whatever the test evidence says.
  assert.equal(commandFailureHeadline({ ...skipped, exitCode: 1 }), `Requested command failed: ${skipped.commandLine}`);
  assert.doesNotMatch(formatCommandFailureEvidence({ ...skipped, exitCode: 1 }), /not accepted/);
});

test("command retry eligibility covers verification and executor recovery", () => {
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "test" }), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "verify" }), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "verifier" }), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "Test" }), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "planner" }), false);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "planner" }, "npm run check"), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "single-shot" }, "npm test"), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "react" }), false);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "executor" }), true);
  assert.equal(commandFailureEligibleForVerifyRetry({ type: "single-shot" }), false);
});

test("missing executables become recoverable command evidence", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /errorCode === "ENOENT"/u);
  assert.match(source, /exitCode: 127/u);
  assert.match(source, /select an allowlisted[\s\S]*fallback/u);
});

test("verify retry budget defaults to 2 with env override and clamp", () => {
  assert.equal(verifyRetryBudgetFromEnv({}), VERIFY_COMMAND_RETRY_BUDGET_DEFAULT);
  assert.equal(VERIFY_COMMAND_RETRY_BUDGET_DEFAULT, 2);
  assert.equal(verifyRetryBudgetFromEnv({ AGENTFLOW_VERIFY_RETRY_BUDGET: "3" }), 3);
  assert.equal(verifyRetryBudgetFromEnv({ AGENTFLOW_VERIFY_RETRY_BUDGET: "0" }), 0);
  assert.equal(verifyRetryBudgetFromEnv({ AGENTFLOW_VERIFY_RETRY_BUDGET: "99" }), VERIFY_COMMAND_RETRY_BUDGET_MAX);
  assert.equal(verifyRetryBudgetFromEnv({ AGENTFLOW_VERIFY_RETRY_BUDGET: "bogus" }), VERIFY_COMMAND_RETRY_BUDGET_DEFAULT);
});

test("npm pre-flight flags missing package.json with a clear diagnostic", () => {
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  assert.equal(npmPreflightDiagnostic("npm run typecheck", repoRoot), null);
  assert.equal(npmPreflightDiagnostic("npm test", repoRoot), null);
  assert.equal(npmPreflightDiagnostic("cargo test", "/nonexistent-dir"), null);
  const emptyDir = mkdtempSync(join(tmpdir(), "agentflow-preflight-"));
  try {
    const diagnostic = npmPreflightDiagnostic("npm run typecheck", emptyDir);
    assert.ok(diagnostic);
    assert.match(diagnostic, /no package\.json found/);
    assert.ok(diagnostic.includes(emptyDir));
    assert.ok(diagnostic.includes("npm run typecheck"));
    const prefixed = npmPreflightDiagnostic("npm --prefix sub run build", repoRoot);
    assert.ok(prefixed);
    assert.match(prefixed, /no package\.json found/);
    assert.ok(prefixed.includes(join(repoRoot, "sub")));
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("verify-stage command failures re-enter the action loop with a retry budget", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /verifyActionRounds:\s+do \{/u);
  assert.match(source, /continue verifyActionRounds;/u);
  assert.match(source, /\} while \(verifyRetryRequested\);/u);
  assert.match(source, /commandFailureEligibleForVerifyRetry\(stagePattern, commandLine\)/u);
  const helper = readFileSync(new URL("./verify-environmental.ts", import.meta.url), "utf8");
  assert.match(helper, /local_command_verify_retry/u);
  assert.match(source, /agentflow-verify-retry-round/u);
  assert.match(helper, /commandFailureDelta\(/u);
  assert.match(source, /stageStateDeltas\.push\(await recordVerifyRetry\(/u);
});

test("recoverable patch conflicts refresh the file and retry inside the same stage", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  const fileActions = readFileSync(new URL("./stage-file-actions.ts", import.meta.url), "utf8");
  const retrySource = readFileSync(new URL("./file-mutation-retry.ts", import.meta.url), "utf8");
  assert.match(fileActions, /isRecoverableFileMutationFailure\(rejectionMessage\)/u);
  assert.match(retrySource, /file_write_retry_scheduled/u);
  assert.match(retrySource, /Regenerate only this patch against the refreshed file content/u);
  assert.match(source, /fileWriteRejectionRecovered\(actionResults, action\)/u);
});

test("verify retries can gather newly requested evidence before selecting a replacement command", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /const executePendingReadRounds = async \(\): Promise<void> => \{/u);
  assert.match(source, /verifyActionRounds:\s+do \{[\s\S]*?await executePendingReadRounds\(\);[\s\S]*?for \(const commandLine/u);
});

test("successful discovery commands can drive a bounded dependent action round", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /successfulCommandsThisRound/iu);
  assert.match(source, /commandDelta\(\{/u);
  assert.match(source, /local_command_success_followup/u);
  assert.match(source, /successfulFollowupsRemaining = Math\.min/iu);
  assert.match(source, /if \(successfulActionsThisRound > 0 && successfulFollowupsRemaining > 0\)/u);
  assert.match(source, /successfulCommandsThisRound \+ successfulWritesThisRound/u);
  assert.doesNotMatch(source, /acceptanceGap && successfulCommandsThisRound/u);
});

test("reused successful receipts do not spend another action-result follow-up round", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  const reusedCommand = source.slice(
    source.indexOf("if (previousCommand)"),
    source.indexOf("const reuseArtifactUri", source.indexOf("if (previousCommand)"))
  );
  const reusedWriteCount = source.slice(
    source.indexOf("const successfulWritesThisRound"),
    source.indexOf("const successfulActionsThisRound")
  );
  assert.doesNotMatch(reusedCommand, /successfulCommandsThisRound\s*\+=\s*1/u);
  assert.match(reusedWriteCount, /return result\.type === "file_write" && Boolean\(result\.artifactUri\);/u);
  assert.doesNotMatch(reusedWriteCount, /file_write_reused/u);
});

test("all command stages retain complete bounded evidence, including reused commands", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  const previousCommandBranch = source.slice(
    source.indexOf("if (previousCommand)"),
    source.indexOf("const reuseArtifactUri", source.indexOf("if (previousCommand)"))
  );
  assert.match(previousCommandBranch, /actionType: "command_evidence_packet"/u);
  assert.match(previousCommandBranch, /commandEvidencePacket\(\[\{ \.\.\.previousCommand, stageId: task\.stageId \}\]\)/u);

  const storedCommandBranch = source.slice(
    source.indexOf("const stored = await getArtifactByUri(artifactUri)"),
    source.indexOf("if (!commandFinalized)", source.indexOf("const stored = await getArtifactByUri(artifactUri)"))
  );
  assert.match(storedCommandBranch, /actionType: "command_evidence_packet"/u);
  assert.match(storedCommandBranch, /commandEvidencePacket\(\[\{ \.\.\.stored, stageId: task\.stageId \}\]\)/u);
  assert.doesNotMatch(storedCommandBranch, /if \(stageInput\.acceptanceContract\)/u);
});

test('reused receipts require bounded provider observation without repeating side effects or resetting retries',()=>{
 const source=readFileSync(new URL('./executor.ts',import.meta.url),'utf8');
 const branch=source.slice(source.indexOf('const reusedObservationsThisRound'),source.indexOf('} while (verifyRetryRequested)',source.indexOf('const reusedObservationsThisRound')));
 assert.match(branch,/reusedObservationFollowupsRemaining > 0/);
 assert.match(branch,/reusedObservationFollowupsRemaining -= 1/);
 assert.match(branch,/await assertLeaseOwned\(\);await assertStageGuard\(false\)/);
 assert.match(branch,/executeWithProviderFallback/);
 assert.match(branch,/routedStageInput,fileReads:stageFileReads,stateDeltas:stageStateDeltas/);
 assert.match(branch,/unconsumedSuccessfulActionResult=/);
 assert.doesNotMatch(branch,/executeAllowedCommand|executeAllowedFileMutation|verifyRetriesRemaining|verifyRetryRound\s*\+=|successfulFollowupsRemaining/);
});

test("bounded exhaustion checkpoints evidence and restores it before the next provider call", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.ok(source.indexOf("const savedContinuation") < source.indexOf("const stageInput"));
  assert.match(source, /savedContinuation\?\.runId === task\.runId && savedContinuation\.taskId === task\.taskId/u);
  const exhaustion = source.slice(source.indexOf("if (unconsumedSuccessfulActionResult)"), source.indexOf('if (output.outcome === "blocked")', source.indexOf("if (unconsumedSuccessfulActionResult)")));
  assert.match(exhaustion, /continuationRound < 3/u);
  assert.match(exhaustion, /await checkpointWorkflowTaskContinuation/u);
  assert.match(exhaustion, /round: continuationRound \+ 1, actionResults/u);
  assert.match(exhaustion, /stateDeltas: stageStateDeltas/u);
  assert.ok(exhaustion.indexOf("checkpointWorkflowTaskContinuation") < exhaustion.indexOf("blockWorkflowTask"));
  assert.doesNotMatch(exhaustion, /completeWorkflowTask/u);
});

test("successful final-round actions cannot complete without consuming their result", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /unconsumedSuccessfulActionResult/u);
  assert.match(source, /bounded action-result follow-up budget was exhausted/u);
  assert.match(source, /if \(output\.outcome === "blocked"\)[\s\S]*?blockWorkflowTask/u);
});

test("malformed patch hunk counts are recoverable inside the same stage", () => {
  assert.equal(isRecoverableFileMutationFailure("File patch rejected: hunk count mismatch; expected -2/+80, received -2/+75."), true);
  assert.equal(isRecoverableFileMutationFailure("File patch rejected: hunk starts outside the target at old line 1."), true);
  assert.equal(isRecoverableFileMutationFailure("File patch rejected: removal mismatch at old line 1."), true);
  assert.equal(isRecoverableFileMutationFailure("File write rejected by blocked path pattern"), false);
  assert.equal(isRecoverableFileMutationFailure("File patch rejected: path escapes the project root."), false);
  assert.equal(isRecoverableFileMutationFailure("File patch rejected: patch is 500000 bytes, max is 200000."), false);
});

test("a refreshed response can supersede a stale rejected patch without inventing a file write", () => {
  const rejected = { type: "file_write_rejected", path: "src/example.ts" };
  assert.equal(fileWriteRejectionRecovered([rejected], rejected), false);
  assert.equal(fileWriteRejectionRecovered([
    rejected,
    { type: "file_write_retry_superseded", path: "src/example.ts" }
  ], rejected), true);
  assert.equal(fileWriteRejectionRecovered([
    rejected,
    { type: "file_write_retry_superseded", path: "src/other.ts" }
  ], rejected), false);
});

test("npm pre-flight is hooked where the executor resolves the command cwd", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /npmPreflightDiagnostic\(commandLine, localProjectRootUri\)/u);
});

test("git porcelain parsing handles modified, untracked, renamed, and deleted entries", () => {
  const parsed = parseGitStatusPorcelain(
    " M src/foo.ts\nM  src/staged.ts\n?? scratch/new.ts\n?? untracked-dir/\nR  old-name.ts -> new-name.ts\n D src/gone.ts\n"
  );
  assert.deepEqual(
    [...parsed].sort(),
    ["src/foo.ts", "src/staged.ts", "scratch/new.ts", "untracked-dir/", "new-name.ts", "src/gone.ts"].sort()
  );
});

test("footprint diff captures only paths that appeared during the stage", () => {
  const before = new Set(["src/foo.ts", "scratch/dirty.ts"]);
  const after = new Set(["src/foo.ts", "scratch/dirty.ts", "src/agent-change.ts"]);
  assert.deepEqual([...diffGitFootprint(before, after)], ["src/agent-change.ts"]);
  assert.deepEqual([...diffGitFootprint(before, before)], []);
});

test("verify failure file extraction parses tsc-style paths and dedupes", () => {
  const files = extractVerifyFailureFiles(
    "packages/perf-harness/src/index.ts(6,30): error TS2835: Relative import paths need explicit file extensions\n" +
      "src/other.ts:12:5: some other diagnostic\n" +
      "just a log line\n" +
      "packages/perf-harness/src/index.ts(6,30): error TS2835: duplicate\n",
    "/repo"
  );
  assert.deepEqual(files, ["packages/perf-harness/src/index.ts", "src/other.ts"]);
});

test("verify failure file extraction relativizes absolute paths and drops outside ones", () => {
  assert.deepEqual(extractVerifyFailureFiles("/repo/src/abs.ts(1,2): error TS1: x", "/repo"), ["src/abs.ts"]);
  assert.deepEqual(extractVerifyFailureFiles("/elsewhere/src/x.ts(1,2): error TS1: x", "/repo"), []);
});

test("verify failures confined outside the agent footprint are environmental", () => {
  const attribution = attributeVerifyFailure({
    outputLines: ["scratch/dirty.ts(6,30): error TS2835: pre-existing breakage"],
    footprintBefore: new Set(["scratch/dirty.ts"]),
    footprintAfter: new Set(["scratch/dirty.ts"]),
    cwd: "/repo"
  });
  assert.equal(attribution.kind, "environmental");
  assert.deepEqual(attribution.files, ["scratch/dirty.ts"]);
});

test("verify failures in clean files the run did not touch are not called pre-existing changes", () => {
  const clean = attributeVerifyFailure({
    outputLines: ["src/clean.test.ts(6,35): error TS7016: missing declaration file"],
    footprintBefore: new Set(),
    footprintAfter: new Set(),
    cwd: "/repo"
  });
  assert.equal(clean.kind, "agent");
  assert.deepEqual(clean.files, ["src/clean.test.ts"]);
  const mixed = attributeVerifyFailure({
    outputLines: ["scratch/dirty.ts(6,30): error TS2835: x", "src/clean.test.ts(6,35): error TS7016: y"],
    footprintBefore: new Set(["scratch/dirty.ts"]),
    footprintAfter: new Set(["scratch/dirty.ts"]),
    cwd: "/repo"
  });
  assert.equal(mixed.kind, "agent");
  const untrackedDirectory = attributeVerifyFailure({
    outputLines: ["scratch/new/dirty.ts(1,1): error TS1: x"],
    footprintBefore: new Set(["scratch/new/"]),
    footprintAfter: new Set(["scratch/new/"]),
    cwd: "/repo"
  });
  assert.equal(untrackedDirectory.kind, "environmental");
});

test("verify failures touching the agent footprint stay agent-attributed", () => {
  const attribution = attributeVerifyFailure({
    outputLines: [
      "src/agent-change.ts(1,1): error TS1234: agent typo",
      "scratch/dirty.ts(6,30): error TS2835: pre-existing breakage"
    ],
    footprintBefore: new Set(["scratch/dirty.ts"]),
    footprintAfter: new Set(["scratch/dirty.ts", "src/agent-change.ts"]),
    cwd: "/repo"
  });
  assert.equal(attribution.kind, "agent");
  assert.deepEqual(attribution.files, ["src/agent-change.ts", "scratch/dirty.ts"]);
});

test("unknown footprint or unparseable output falls back to agent attribution", () => {
  const unknown = attributeVerifyFailure({
    outputLines: ["scratch/dirty.ts(6,30): error TS2835: x"],
    footprintBefore: null,
    footprintAfter: null,
    cwd: "/repo"
  });
  assert.equal(unknown.kind, "agent");
  const unparseable = attributeVerifyFailure({
    outputLines: ["something failed with no file paths"],
    footprintBefore: new Set(),
    footprintAfter: new Set(),
    cwd: "/repo"
  });
  assert.equal(unparseable.kind, "agent");
  assert.deepEqual(unparseable.files, []);
});

test("git status snapshot returns null outside a git repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-nogit-"));
  try {
    assert.equal(await snapshotGitStatus(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("git status snapshot captures new files in a git repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-git-"));
  try {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "ignore" });
    writeFileSync(join(dir, "new.ts"), "export const x = 1;\n");
    const snapshot = await snapshotGitStatus(dir);
    assert.ok(snapshot?.has("new.ts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("environmental verify failures block before the retry budget is touched", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  const helper = readFileSync(new URL("./verify-environmental.ts", import.meta.url), "utf8");
  assert.match(helper, /attributeVerifyCommandFailure\(\{/u);
  assert.match(helper, /local_command_verify_environmental/u);
  assert.match(source, /if \(verifyEnvironmentalBlock\) break verifyActionRounds;/u);
  const attributionIndex = source.indexOf("verifyEnvironmentalBlock = await environmentalVerifyBlock(");
  const decrementIndex = source.indexOf("verifyRetriesRemaining -= 1");
  assert.ok(attributionIndex >= 0 && decrementIndex > attributionIndex);
});

test("both early completion gates include authoritative restored action results", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.ok(source.includes('actionType: "completion_contract_feedback", summary: initialCompletionViolation'));
  // Only failures that repeat the pre-change baseline are waived beside a passing check.
  assert.ok(source.includes('const acceptanceGap = routedStageInput.acceptanceContract ? null : (verificationCompletionReason(routedStageInput, withoutWaivedCommands(actionResults, waivedVerificationCommands(actionResults)))\n          ?? completionReason'));
  assert.ok(source.includes('const completionReason=(candidate:StageExecutionOutput)=>unfulfilledCompletionReason(routedStageInput,candidate,runtimeCompletionEvidence)'));
  assert.ok(source.includes('runtimeCompletionEvidence={};'));
  assert.ok(source.includes('await verifyLegacyNoChangeRecovery(noChangeInput)'));
  const firstRefresh = source.indexOf('await refreshCompletionEvidence();');
  assert.ok(firstRefresh>=0&&firstRefresh<source.indexOf('const initialCompletionViolation ='));
  const actionGap = source.indexOf('const acceptanceGap =');
  assert.ok(source.lastIndexOf('await refreshCompletionEvidence();',actionGap)>source.indexOf('if (deferredCommands.length)',firstRefresh));
  const finalGate = source.indexOf('const verificationViolation =');
  assert.ok(source.lastIndexOf('await refreshCompletionEvidence();',finalGate)>source.indexOf('const typedGate = acceptanceGate'));
  for (const gate of ["initialCompletionViolation", "repeatedViolation"]) {
    const typedGuard = gate === "initialCompletionViolation" ? "routedStageInput.acceptanceContract ? null : " : "";
    assert.ok(source.includes(`const ${gate} = ${typedGuard}completionReason({ ...output, artifact: { ...output.artifact, actionResults } });`));
  }
});

test("out-of-policy commands and writes become exact actionable policy approvals", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  const fileActions = readFileSync(new URL("./stage-file-actions.ts", import.meta.url), "utf8");
  assert.match(source, /actionType: "project_policy_change"/u);
  assert.match(source, /changeKind: "allowed_command", proposedRule: normalizeActionText\(commandLine\)/u);
  assert.match(fileActions, /changeKind: "allowed_write_path", proposedRule: fileWrite\.path/u);
  assert.match(source, /type: "project_policy_change_approval_pending"/u);
  assert.match(source, /status: "approval_pending"/u);
});
test('oversized allowed replacements reroute inside bounded mutation budget without path widening',()=>{
  const source=readFileSync(new URL('./stage-file-actions.ts',import.meta.url),'utf8');
  const start=source.indexOf('const patchHint = !isPatch');
  const end=source.indexOf('const approval = await requestActionApproval',start);
  const branch=source.slice(start,end);
  assert.match(branch,/oversizedReplacementPatchHint\(fileWrite.path,filePayload,project\)/);
  assert.match(branch,/mutationRetriesRemaining>0/);
  assert.match(branch,/mutationRetriesRemaining-=1/);
  assert.match(branch,/file_write_patch_reroute/);
  assert.match(branch,/previousHash:fresh.sha256/);
  assert.match(branch,/await assertLeaseOwned\(\);await assertStageGuard\(false\)/);
  assert.match(branch,/return result\(true\)/);
  const worker=readFileSync(new URL('./executor.ts',import.meta.url),'utf8');
  assert.match(worker,/if \(fileDispatch.retryRequested\) \{\s*verifyRetryRequested = true;\s*continue verifyActionRounds;/);
  assert.doesNotMatch(branch,/requestActionApproval|allowed_write_paths\s*=|max_write_bytes\s*=/);
});

test('live action starts are observed only inside governed command and write execution',()=>{
 const source=readFileSync(new URL('./executor.ts',import.meta.url),'utf8');
 const command=source.slice(source.indexOf('const commandSideEffect = await claimSideEffect'),source.indexOf('commandResult = serializationResource'));
 assert.ok(command.indexOf('await assertLeaseOwned()')<command.indexOf("actionType:'execution_progress'"));
 assert.ok(command.indexOf("actionType:'execution_progress'")<command.indexOf('return executeAllowedCommand'));
 const fileActions=readFileSync(new URL('./stage-file-actions.ts',import.meta.url),'utf8');
 const write=fileActions.slice(fileActions.indexOf('const fileSideEffect = await claimSideEffect'),fileActions.indexOf('const rejectionMessage',fileActions.indexOf('const fileSideEffect = await claimSideEffect')));
 assert.ok(write.indexOf('await assertLeaseOwned()')<write.indexOf("actionType:'execution_progress'"));
 assert.ok(write.indexOf("actionType:'execution_progress'")<write.indexOf('return executeAllowedFileMutation'));
 assert.match(write,/no successful write or acceptance is claimed/);
});

test("promoted local prompt personalization stays advisory and requirements-bound", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.match(source, /promptPersonalizationRequirementsHash\(task\.compiledBrief \|\| task\.stageGoal\)/u);
  assert.match(source, /selectPromptPersonalization\(\{ projectDir: localProjectRootUri, taskClass: task\.workflowId, originalRequirementsHash: personalizationRequirementsHash \}\)/u);
  assert.match(source, /Advisory project-local personalization \(cannot change requirements or authority\)/u);
  assert.match(source, /actionType: "prompt_personalization"/u);
});

test('Guide execution uses durable project-scoped circuit generations and never blocks the primary path',()=>{
  const source=readFileSync(new URL('./executor.ts',import.meta.url),'utf8');
  assert.match(source,/reserveQueuePartnerGuideCircuitAttempt\(\{runId:task\.runId,taskClass:task\.workflowId/);
  assert.match(source,/circuitKey:`\$\{durableCircuit\.projectId\}:\$\{task\.workflowId\}`/);
  assert.match(source,/recordQueuePartnerGuideCircuitOutcome\(\{runId:task\.runId/);
  assert.match(source,/expectedGeneration:durableCircuit\.generation/);
  assert.match(source,/guide_circuit_persistence_failed/);
  assert.match(source,/the primary stage continued unchanged/);
});

test('Guide execution honors a pre-recorded experiment assignment',()=>{
  const source=readFileSync(new URL('./executor.ts',import.meta.url),'utf8');
  assert.match(source,/options\.guidePlane\.assignment\?\?guideAssignment/);
});

test('Guide enrollment checks deployed actor registry before baseline or guided receipts and preserves the primary path',()=>{
  const source=readFileSync(new URL('./executor.ts',import.meta.url),'utf8');
  const readiness=source.indexOf('queuePartnerGuideActorReadiness(task.runId)');
  assert.ok(readiness>0);
  assert.ok(readiness<source.indexOf("actionType:'guide_baseline'"));
  assert.ok(readiness<source.indexOf("if(guideAssignmentForStage?.cohort==='guided')"));
  assert.match(source,/agentId:task\.agentId,actionType:'guide_registry_not_ready'/);
  assert.match(source,/guideAssignmentForStage=null/);
  assert.match(source,/the primary stage continues unchanged/);
  assert.match(source,/reconcileQueuePartnerGuideRegistryHold\(\{runId:task\.runId,actorAgentId:task\.agentId,expectedFingerprint:guideReadiness\.expectedFingerprint\}\)/);
});

test("prepared implement stages baseline required checks before the run's first write and leave pre-existing failures to the gate", () => {
  const source = readFileSync(new URL("./executor.ts", import.meta.url), "utf8");
  assert.ok(source.includes("const implementBaseline = !repairParent && implementStageRecordsBaseline(Boolean(preparation?.workspace), task.executionPipeline, stagePattern.type);"));
  assert.ok(source.includes("deferredCommands: implementBaseline ? [...deferredCommands, ...declaredPipelineCommands] : deferredCommands"));
  assert.ok(source.includes("if (deferredCommands.length || baselineFirst.length) output = { ...output, requestedCommands: baselineFirst };"));
  assert.ok(source.includes("declaredPipelineCommands.some(command => sameCommand(command, commandLine)))) && !hasVerificationBaseline(baselines, commandLine);"));
  assert.ok(source.includes("...unusableBaselineReceipt(commandLine, baselineObservation, artifactUri)"));
  const failurePath = source.indexOf("&& !commandFailurePrecedesGovernedWrites(stagePattern, output)");
  assert.match(source.slice(failurePath, source.indexOf(") {", failurePath)), /!failureLeftToBaselineGate\(baselineObservation, baselineComparison\)/u);
});
