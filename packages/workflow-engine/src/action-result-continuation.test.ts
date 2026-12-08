import assert from "node:assert/strict";
import test from "node:test";
import { continuationBackoff, continuationRequestedFileReads, continuationMatchesExecutionContract, isVerificationCommand, pendingEvidenceReason, verificationWriteSubject } from "./action-result-continuation.js";
import type { StageExecutionOutput } from "../../model-providers/src/types.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { externalApprovalFingerprint } from "../../governance/src/external-approval-record.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";

test('repaired execution ignores historical cached reads and resumes only its own checkpoint',()=>{
  const current='existing-assignment-repaired:synthetic-run:7';
  assert.equal(continuationMatchesExecutionContract({fileReads:[{path:'old.ts'}]},current),false);
  assert.equal(continuationMatchesExecutionContract({executionContractId:'existing-assignment-repaired:synthetic-run:6'},current),false);
  assert.equal(continuationMatchesExecutionContract({executionContractId:current,fileReads:[{path:'new.ts'}]},current),true);
  assert.equal(continuationMatchesExecutionContract({},undefined),true);
  assert.equal(continuationMatchesExecutionContract({},'ordinary-contract'),true);
});

test("real worker checkpoints and resumes final command results without executing them twice", async (t) => {
  if (!process.env.AGENTFLOW_CONTINUATION_TEST_CHILD) {
    for (const mode of ["command", "read", "checkpoint-read", "checkpoint-missing", "read-command", "read-withdrawal",
      "verification-reuse", "verification-failed", "verification-missing", "verification-truncated",
      "external-approved", "external-high-unapproved"]) {
    // This synthetic fixture owns its provider route. A configured runtime
    // fallback may legitimately add a provider turn before source reads;
    // never let that ambient setting alter these exact command-count cases.
    const childEnv: NodeJS.ProcessEnv = { ...process.env, AGENTFLOW_CONTINUATION_TEST_CHILD: "1", AGENTFLOW_FALLBACK_PROVIDER: "mock" };
    childEnv.AGENTFLOW_CONTINUATION_TEST_MODE = mode;
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--test", fileURLToPath(import.meta.url)], {
      env: childEnv, encoding: "utf8", timeout: 60_000
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /CONTINUATION_WORKER_ASSERTIONS_PASSED/);
    }
    return;
  }
  // Mock external boundaries, not executor orchestration, completion gates, or
  // idempotency logic. No database or hosted model is contacted by this test.
  const replace = async (relative: string, overrides: Record<string, unknown>) => {
    const url = new URL(relative, import.meta.url).href;
    const original = await import(url);
    const defaults = relative.endsWith("/postgres.js")
      ? Object.fromEntries(Object.entries(original).map(([name, value]) => [name, typeof value === "function"
        ? () => { throw new Error(`Unmocked storage boundary: ${name}`); } : value])) : original;
    t.mock.module(url, { namedExports: { ...defaults, ...overrides } });
  };
  const mode = process.env.AGENTFLOW_CONTINUATION_TEST_MODE;
  const external = mode === "external-approved" || mode === "external-high-unapproved";
  const externalAllowed = mode === "external-approved";
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  let externalFixture: { root: string; command: string; revision: string; target: string; proofDir: string } | undefined;
  if (external) {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "external-approval-worker-")));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, "source");
    const target = path.join(directory, "target.git");
    const proofDir = path.join(directory, "proofs");
    await fs.mkdir(root);
    await fs.mkdir(proofDir, { mode: 0o700 });
    git(root, "init", "-q");
    git(root, "-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.test",
        "commit", "--allow-empty", "-qm", "Synthetic external approval fixture");
    const revision = git(root, "rev-parse", "HEAD");
    git(directory, "init", "--bare", "-q", target);
    const command = `git push ${target} ${revision}:refs/heads/fixture`;
    externalFixture = { root, command, revision, target, proofDir };
    process.env.AGENTFLOW_EXTERNAL_APPROVAL_DIR = proofDir;
  }
  let approvalCards = 0;
  const receiptCase = mode?.startsWith("receipt-") === true;
  const verificationReuse = mode?.startsWith("verification-") === true;
  const mixedRequests = mode === "read-command" || mode === "read-withdrawal";
  const checkpointSeeded = mode === "checkpoint-read" || mode === "checkpoint-missing";
  const checkpointPath = mode === "checkpoint-missing" ? "missing-continuation-source.txt" : "package.json";
  let checkpoint: Record<string, any> | undefined = checkpointSeeded ? {
    version: 1,
    round: 1,
    actionResults: [],
    fileReads: [],
    stateDeltas: [],
    pendingOutput: { requestedFileReads: [checkpointPath], requestedFileSearches: [] }
  } : undefined;
  let completed: Record<string, any> | undefined;
  let blocked: Record<string, any> | undefined;
  let executions = 0;
  let providerCalls = 0;
  let resumed = checkpointSeeded;
  const sourceOnly = mode === "read" || checkpointSeeded;
  const receipts = new Map<string, any>();
  const artifacts = new Map<string, any>();
  const effects = new Map<string, any>();
  let claims = 0, finalizations = 0;
  const task = {
    runId: "synthetic-run", taskId: "synthetic-task", stageId: "inspect", agentId: "test-agent",
    agentName: "Test", agentPrompt: "Inspect the fixture", workflowId: "test-workflow",
    workflowTask: "Inspect fixture", stageGoal: "Inspect fixture", compiledBrief: "Inspect fixture",
    projectRootUri: externalFixture?.root ?? process.cwd(), workerId: "test-worker", fencingToken: "1", priorReceipts: [],
    projectConfig: { project: { name: "fixture" }, policies: { require_approval_for_external_actions: external, accept_signed_external_approvals: external }, actions: { allowed_commands: [externalFixture?.command ?? "node *"], require_approval_for: [] } },
    stagePattern: { type: "react", maxIterations: 3, requiresVerifier: false, promotionGate: "none", stopConditions: [] }
  };
  const collection = { status: mode === "verification-failed" ? "failed" : "passed", cases: 1,
    passed: mode === "verification-failed" ? 0 : 1, skipped: 0, reason: mode === "verification-failed" ? "Required fixture failed" : null };
  const environment = { schemaVersion: 1, authority: "execution-evidence-only", runId: task.runId, taskId: task.taskId,
    status: "ready", cleanup: "complete", recipeHash: "frozen-recipe", sourceHash: "exact-candidate-source",
    receiptPath: "/synthetic/owned-environment-receipt.json" };
  await replace("../../storage/src/client.js", {
    withClient: async (operation: (client: any) => unknown) => operation({
      query: async (sql: string, args: unknown[]) => {
        assert.match(sql, /from artifacts a/u);
        assert.match(sql, /join workflow_tasks wt/u);
        assert.deepEqual(args, [task.runId]);
        return { rows: [] }; // This fixture has no stored source writes.
      }
    })
  });
  await replace("../../storage/src/postgres.js", {
    claimNextWorkflowTask: async () => task, startWorkflowTask: async () => {},
    assertWorkflowTaskLease: async () => {}, renewWorkflowTaskLease: async () => true,
    getArtifactByUri: async (uri: string) => uri.endsWith("/continuation")
      ? checkpoint && { runId: task.runId, taskId: task.taskId, content: checkpoint } : artifacts.get(uri),
    recordRunAction: async (action: any) => {
      const uri = action.idempotencyKey ? `db://workflow_runs/${task.runId}/${action.artifactKind}/${action.idempotencyKey}` : `db://synthetic/${artifacts.size}`;
      const content = { ...action.artifactContent, ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}) };
      const row = { uri, runId: task.runId, taskId: task.taskId, kind: action.artifactKind, createdAt: new Date().toISOString(), content };
      artifacts.set(uri, row);
      if (action.idempotencyKey) receipts.set(action.idempotencyKey, row);
      return uri;
    },
    findRunActionByIdempotencyKey: async (input: any) => {
      assert.equal(input.runId, task.runId); assert.equal(input.artifactKind, "command_output");
      const row = receipts.get(input.idempotencyKey);
      if (!row) return null;
      assert.equal(row.content.idempotencyKey, input.idempotencyKey);
      if (!receiptCase) { assert.equal(row.content.requestedByTaskId, task.taskId); assert.equal(row.content.requestedByStageId, task.stageId); }
      if (mode !== "verification-missing") return row;
      const content = { ...row.content }; delete content.verificationRecipe;
      return { ...row, content };
    },
    getSideEffectReceipt: async ({ projectId, idempotencyKey }: any) => { assert.equal(projectId, task.runId); return effects.get(idempotencyKey) ?? null; },
    claimSideEffect: async (input: any) => { claims++; effects.set(input.idempotencyKey, { ...input, status: "pending", receipt: {} }); return { status: "claimed", claimToken: "fixture-claim" }; },
    finalizeSideEffect: async (input: any) => { finalizations++; effects.set(input.idempotencyKey, { ...effects.get(input.idempotencyKey), status: "completed", receipt: input.receipt }); return true; }, dismissSupersededActionApprovals: async () => {},
    requestActionApproval: async (input: any) => {
      if (!external || externalAllowed) throw new Error("Unexpected approval boundary");
      approvalCards++;
      assert.equal(input.policyDecision.externalApproval.status, "fallback");
      return { approvalId: "external-fixture-card", status: "pending", artifactUri: "db://synthetic/fallback" };
    },
    checkpointWorkflowTaskContinuation: async (input: any) => { checkpoint = JSON.parse(JSON.stringify(input.continuation)); },
    completeWorkflowTask: async (input: any) => { completed = input; },
    blockWorkflowTask: async (input: any) => { if (verificationReuse || receiptCase || external) blocked = input; else throw new Error(`Unexpected block: ${input.reason}`); },
    failWorkflowTask: async (input: any) => { throw new Error(`Unexpected failure: ${JSON.stringify(input)}`); }
  });
  await replace("./stage-authority.js", { createRenewingStageAuthority: async () => async () => {} });
  await replace("./stage-telemetry.js", { createStageTelemetry: () => ({ end() {}, setRoute() {} }), flushStageTelemetry: async () => {} });
  await replace("./memory-graph-wiring.js", { buildMemoryContextForStage: async () => [], recordStageMemoryGraph: async () => {} });
  await replace('../../storage/src/provider-dispatch-recovery.js',{unresolvedProviderDispatches:async()=>[]});
  await replace("./recovery-evidence.js", { recoveryEvidence: async () => "" });
  await replace("./fleet-usage.js", { recordDirectProviderUsage: async () => 0 });
  await replace("../../agent-registry/src/loaders.js", { loadProjectConfig: async () => { throw new Error("Use snapshot"); } });
  await replace("../../model-providers/src/routing.js", { selectModelRoute: async () => ({ providerId: "mock", modelTier: "fast", reason: "fixture" }) });
  const actualCommandExecutor = external ? await import("../../local-tools/src/command-executor.js") : undefined;
  await replace("../../local-tools/src/command-executor.js", {
    assertCommandAllowed: actualCommandExecutor?.assertCommandAllowed ?? (() => {}),
    commandSerializationResource: () => null,
    executeAllowedCommand: async (input: any) => {
      executions++;
      if (actualCommandExecutor) return actualCommandExecutor.executeAllowedCommand(input);
      const { commandLine } = input;
      return { commandLine, cwd: process.cwd(), exitCode: 0, stdout: "retained-final-evidence", stderr: "", timedOut: false, signal: null, durationMs: 1,
        ...(verificationReuse ? { verificationRecipe: collection, environment, outputTruncated: mode === "verification-truncated" } : {}) };
    }
  });
  await replace("../../local-tools/src/file-reader.js", {
    executeAllowedFileRead: async ({ relativePath }: any) => {
      if (relativePath === "missing-continuation-source.txt") throw new Error("File not found: missing-continuation-source.txt");
      return { relativePath, content: '{"name":"fixture"}', bytesRead: 18, truncated: false, sha256: "fixture-hash" };
    }
  });
  await replace("../../model-providers/src/index.js", {
    executeWithProviderFallback: async ({ stageInput }: any) => {
      providerCalls++;
      if (external) {
        return { output: { summary: "Inspect the exact external action receipt.", artifact: { findings: ["Synthetic external action"] },
          requestedCommands: providerCalls === 1 ? [externalFixture!.command] : [] },
          attempts: [], actualProvider: "mock", actualModel: "mock", fallbackUsed: false };
      }
      if (receiptCase) {
        if (providerCalls > 1) assert.ok(stageInput.priorReceipts.some((receipt: any) => receipt.summary.includes("retained-final-evidence")));
        return { output: { summary: "Stored command observation inspected.", artifact: { findings: ["Synthetic command observation"] },
          requestedCommands: providerCalls === 1 ? ["node --version observation-readable"] : [] },
          attempts: [], actualProvider: "mock", actualModel: "mock", fallbackUsed: false };
      }
      if (verificationReuse) {
        if (providerCalls > 1) assert.equal(executions, 1, "Repeating the same observed verification cannot execute it twice");
        const command = "node --test tests/frozen.test.mjs";
        return { output: { summary: "Actual fixture verification evidence reviewed.", artifact: { findings: ["Fixture check observed"] },
          requestedCommands: mode === "verification-failed" ? (providerCalls === 1 ? [command, command] : []) : providerCalls < 3 ? [command] : [] },
          attempts: [], actualProvider: "mock", actualModel: "mock", fallbackUsed: false };
      }
      if (mixedRequests) {
        if (providerCalls === 1) return { output: {summary:"Inspect before selecting the command.",artifact:{},requestedFileReads:["package.json"],requestedCommands:["node --version observation-readable"]},attempts:[],actualProvider:"mock",actualModel:"mock",fallbackUsed:false};
        if (providerCalls === 2) {
          assert.equal(executions,0,"Reading source must not execute the earlier command implicitly");
          assert.ok(stageInput.fileReads.some((read:any)=>read.path==='package.json'));
          const receipt=stageInput.priorReceipts.find((receipt:any)=>receipt.actionType==='read_round_action_state');
          assert.ok(receipt,"The provider must know the previous command request has not executed or been queued");
          const state=JSON.parse(receipt.summary.slice(receipt.summary.indexOf('\n')+1));
          assert.deepEqual(state.unexecutedCommands,["node --version observation-readable"]);
          assert.equal(state.newEffectsDuringReadStep,false);
          return {output:{summary:"Read evidence consumed; select the next allowed action.",artifact:{findings:["Source inspected"]},requestedCommands:mode==='read-withdrawal'?[]:["node --version observation-readable"]},attempts:[],actualProvider:"mock",actualModel:"mock",fallbackUsed:false};
        }
        assert.equal(executions,1,"An explicitly restated command executes only once");
        assert.ok(stageInput.priorReceipts.some((receipt:any)=>receipt.summary.includes('retained-final-evidence')));
        return {output:{summary:"Actual command evidence consumed.",artifact:{findings:["Source and command inspected"]},requestedCommands:[]},attempts:[],actualProvider:"mock",actualModel:"mock",fallbackUsed:false};
      }
      if (sourceOnly) {
        if (resumed) {
          assert.ok(stageInput.fileReads.length > 0, "Source observations survive checkpoint");
          assert.ok(stageInput.priorReceipts.some((receipt: any) => receipt.actionType === "stage_continuation_resumed"));
          const supplied = stageInput.fileReads.find((read: any) => read.path === checkpointPath);
          if (mode === "checkpoint-missing") assert.match(supplied?.error ?? "", /not found|ENOENT|does not exist/i);
          if (mode === "checkpoint-read") assert.ok(supplied?.content.includes('"name"'), "Checkpointed source request is fulfilled before the resumed provider turn");
        }
        return { output: { summary: "Source evidence inspected for the fixture.", artifact: { findings: ["Source inspection"] },
          requestedFileReads: resumed ? [] : ["package.json"], requestedCommands: [] },
          attempts: [], actualProvider: "mock", actualModel: "mock", fallbackUsed: false };
      }
      if (resumed) {
        const resume = stageInput.priorReceipts.find((receipt: any) => receipt.actionType === "stage_continuation_resumed");
        assert.ok(resume, "Fresh provider turn must receive continuation context");
        assert.match(resume.summary, /observation-4/);
        assert.ok(stageInput.priorReceipts.some((receipt: any) => receipt.summary.includes("retained-final-evidence")));
        assert.ok(stageInput.stateDeltas.length > 0, "Command state deltas survive checkpoint");
      }
      return { output: { summary: "Fixture observation recorded and reviewed.", artifact: { findings: ["Fixture observation"] },
        requestedCommands: resumed && providerCalls > 5 ? [] : [`node --version observation-${resumed ? 4 : providerCalls}`] },
        attempts: [], actualProvider: "mock", actualModel: "mock", fallbackUsed: false };
    }
  });
  const { runWorkerOnce, actionIdempotencyKey } = await import("./executor.js");
  if (externalFixture) {
    const { command, proofDir, revision, root, target } = externalFixture;
    const actionId = actionIdempotencyKey({
      taskId: task.taskId, stageId: task.stageId, agentId: task.agentId,
      actionType: "local_command", target: command, payload: command, normalizePayload: true,
    });
    const projectHash = createHash("sha256").update(root).digest("hex");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const issuer = "fixture-issuer", audience = "fixture-worker", repository = "example/widgets";
    const action = { repository, revision, target, operation: "git push", runId: task.runId, actionId };
    await fs.writeFile(path.join(proofDir, `trust-${projectHash}.json`),
      JSON.stringify({ issuer, audience, repository,
        publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() }), { mode: 0o600 });
    await fs.writeFile(path.join(proofDir, `commands-${projectHash}.json`),
      JSON.stringify({ recipes: [{ commandLine: command, ...action,
        minimumRisk: externalAllowed ? "medium" : "high" }] }), { mode: 0o600 });
    const fingerprint = externalApprovalFingerprint(action);
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({
      version: 1, issuer, audience, action, fingerprint, approvalId: "fixture-approval",
      auditRef: "audit:fixture-approval", risk: "medium", decision: "governance-auto",
      verification: "issuer-policy", approver: issuer, interface: "policy",
      decidedAt: now, issuedAt: now, expiresAt: now + 120,
    }));
    await fs.writeFile(path.join(proofDir, `proof-${fingerprint}.json`),
      JSON.stringify({ payload: payload.toString("base64url"),
        signature: sign(null, payload, privateKey).toString("base64url") }), { mode: 0o600 });
  }
  if (receiptCase) {
    const command = "node --version observation-readable";
    const key = actionIdempotencyKey({ taskId: task.taskId, stageId: task.stageId, agentId: task.agentId,
      actionType: "local_command", target: command, payload: command, normalizePayload: true });
    const uri = `db://workflow_runs/${task.runId}/command_output/${key}`;
    const row = { uri, runId: task.runId, taskId: task.taskId, kind: "command_output", content: {
      commandLine: command, exitCode: 0, timedOut: false, stdout: "retained-final-evidence", stderr: "",
      idempotencyKey: key, requestedByTaskId: task.taskId, requestedByStageId: task.stageId } };
    const effect = { status: "completed", operation: "local_command", target: command, receipt: { artifactUri: uri, exitCode: 0, timedOut: false } };
    if (mode === "receipt-run") row.runId = "foreign-run";
    if (mode === "receipt-task") row.taskId = "foreign-task";
    if (mode === "receipt-content-task") row.content.requestedByTaskId = "foreign-task";
    if (mode === "receipt-stage") row.content.requestedByStageId = "foreign-stage";
    if (mode === "receipt-command") row.content.commandLine = "node different-command";
    if (["receipt-pending", "receipt-uncertain"].includes(mode!)) effect.status = mode!.slice(8);
    if (mode === "receipt-operation") effect.operation = "file_write";
    if (mode === "receipt-target") effect.target = "node different-command";
    if (mode === "receipt-uri") effect.receipt.artifactUri = "db://foreign/artifact";
    if (mode === "receipt-outcome") effect.receipt.exitCode = 1;
    if (mode === "receipt-timedout") effect.receipt.timedOut = true;
    receipts.set(key, row); artifacts.set(uri, row);
    if (mode !== "receipt-missing") effects.set(key, effect);
  }
  const first = await runWorkerOnce(1, { recoverExpiredLeases: false });
  if (externalFixture) {
    assert.equal(approvalCards, externalAllowed ? 0 : 1);
    assert.equal(executions, externalAllowed ? 1 : 0);
    assert.equal(claims, externalAllowed ? 1 : 0);
    const receipts = [...artifacts.values()].filter(row => row.kind === "command_output");
    assert.equal(receipts.length, externalAllowed ? 1 : 0);
    const destination = spawnSync("git", ["rev-parse", "--verify", "refs/heads/fixture"], {
      cwd: externalFixture.target, encoding: "utf8", timeout: 10000,
    });
    if (externalAllowed) {
      assert.equal(first.completed, 1);
      assert.equal(receipts[0].content.externalApproval.approvalId, "fixture-approval");
      assert.equal(destination.status, 0, destination.stderr);
      assert.equal(destination.stdout.trim(), externalFixture.revision);
    } else {
      assert.equal(first.completed, 0);
      assert.notEqual(destination.status, 0);
    }
    console.log("CONTINUATION_WORKER_ASSERTIONS_PASSED"); return;
  }
  if (receiptCase) {
    const valid = mode === "receipt-finalized";
    assert.equal(executions, 0, "Known command evidence must never execute again, including when its effect receipt is missing");
    assert.equal(claims, 0); assert.equal(finalizations, 0, "Observation cannot silently finalize a prior effect");
    assert.equal(first.completed, valid ? 1 : 0); assert.equal(Boolean(completed), valid); assert.equal(Boolean(blocked), !valid);
    assert.equal(providerCalls, valid ? 2 : 1, "Only a finalized observation reaches the result-consumption turn");
    assert.equal([...artifacts.values()].filter(row => row.kind === "command_output").length, 1);
    assert.equal([...artifacts.values()].filter(row => row.kind === "action_reuse").length, valid ? 1 : 0);
    if (!valid) assert.ok(blocked!.artifact.actionResults.some((action: any) => action.type === "local_command_side_effect_unverified"));
    console.log("COMMAND_RECEIPT_RECOVERY_ASSERTIONS_PASSED " + mode); return;
  }
  if (verificationReuse) {
    assert.equal(executions, 1); assert.equal(providerCalls, mode === "verification-failed" ? 2 : 3);
    assert.equal(checkpoint, undefined, "Complete reused observations need no extra continuation");
    const successful = mode === "verification-reuse";
    assert.equal(first.completed, successful ? 1 : 0);
    assert.equal(Boolean(completed), successful); assert.equal(Boolean(blocked), !successful);
    const final = (completed ?? blocked)!;
    const reused = final.artifact.actionResults.filter((action: any) => action.type === "local_command_reused");
    assert.equal(reused.length, 1);
    assert.deepEqual(reused[0].environment, environment, "Retain the exact source-bound environment observation");
    assert.deepEqual(reused[0].verificationRecipe, mode === "verification-missing" ? undefined : collection);
    assert.equal(reused[0].outputTruncated, mode === "verification-truncated");
    assert.ok(artifacts.get(reused[0].artifactUri), "Reuse refers to the stored original command receipt");
    if (!successful) assert.match(blocked!.reason, mode === "verification-truncated" ? /truncated output/u : /declared test collection is incomplete or failed/u);
    console.log("CONTINUATION_WORKER_ASSERTIONS_PASSED");return;
  }
  if(mixedRequests){
    assert.equal(first.completed,1);assert.equal(executions,mode==='read-withdrawal'?0:1);
    assert.equal(checkpoint,undefined,"Request-state clarification consumes no retry or extra continuation");
    console.log("CONTINUATION_WORKER_ASSERTIONS_PASSED");return;
  }
  if (checkpointSeeded) {
    assert.equal(first.completed, 1);
    assert.equal(providerCalls, 1, "Checkpoint evidence is fulfilled before the first resumed provider turn");
    console.log("CONTINUATION_WORKER_ASSERTIONS_PASSED");
    return;
  }
  assert.equal(first.completed, 0, "Exhausted followup budget is not completion");
  assert.equal(completed, undefined);
  assert.equal(checkpoint?.round, 1);
  if (sourceOnly) {
    assert.equal(executions, 0);
    resumed = true;
    assert.equal((await runWorkerOnce(1, { recoverExpiredLeases: false })).completed, 1);
    console.log("CONTINUATION_WORKER_ASSERTIONS_PASSED");
    return;
  }
  assert.equal(executions, 4, "Final new command executes before checkpoint");
  assert.ok(checkpoint?.actionResults.some((action: any) => action.commandLine === "node --version observation-4" && action.exitCode === 0));
  resumed = true;
  const second = await runWorkerOnce(1, { recoverExpiredLeases: false });
  assert.equal(second.completed, 1);
  assert.equal(executions, 4, "Resume cannot redispatch the executed final command");
  assert.ok((completed as Record<string, any> | undefined)?.artifact.actionResults.some((action: any) => action.commandLine === "node --version observation-4" && action.exitCode === 0));
  console.log("CONTINUATION_WORKER_ASSERTIONS_PASSED");
});

test("unchanged continuation evidence backs off finitely and new evidence resets it", () => {
  const actions = [{ commandLine: "npm test", exitCode: 0, artifactUri: "db://example/test" }];
  let checkpoint = continuationBackoff({}, actions);
  assert.equal(checkpoint.delaySeconds, 5);
  for (const expected of [10, 20, 40, 40]) {
    checkpoint = continuationBackoff(checkpoint, actions);
    assert.equal(checkpoint.delaySeconds, expected);
  }
  assert.equal(continuationBackoff(checkpoint, [...actions, { commandLine: "npm run typecheck", exitCode: 0 }]).delaySeconds, 5);
});

test("JSONB object key ordering is not counted as progress", () => {
  const prior = continuationBackoff({}, [{ commandLine: "npm test", result: { stdout: "ok", exitCode: 0 } }]);
  const next = continuationBackoff(prior, [{ result: { exitCode: 0, stdout: "ok" }, commandLine: "npm test" }]);
  assert.equal(next.progressFingerprint, prior.progressFingerprint);
  assert.equal(next.delaySeconds, 10);
});

test("reused command receipts are not counted as progress", () => {
  const actions = [{ commandLine: "npm test", exitCode: 0 }];
  const prior = continuationBackoff({}, actions);
  const next = continuationBackoff(prior, [...actions, { type: "local_command_reused", commandLine: "npm test" }]);
  assert.equal(next.progressFingerprint, prior.progressFingerprint);
  assert.equal(next.unchangedRounds, 1);
});

test("unconsumed read and search requests cannot be accepted as completion", () => {
  const output = { summary: "Done", artifact: {}, requestedCommands: [], requestedFileWrites: [] } as StageExecutionOutput;
  assert.equal(pendingEvidenceReason(output), null);
  assert.notEqual(pendingEvidenceReason({ ...output, requestedFileReads: ["src/example.ts"] }), null);
  assert.notEqual(pendingEvidenceReason({ ...output, requestedFileSearches: ["example"] }), null);
  assert.match(pendingEvidenceReason({ ...output, requestedFileReads: ["missing.ts"] }, [
    { path: "missing.ts", content: "", truncated: false, error: "File not found" }
  ]) ?? "", /unavailable: missing\.ts: File not found/);
  assert.match(pendingEvidenceReason({ ...output, requestedFileReads: ["src/example.ts"] }, [
    { path: "src/example.ts", content: "export {};", truncated: false, sha256: "abc" }
  ]) ?? "", /supplied but not consumed/);
});

test("checkpointed source requests are normalized and deduplicated", () => {
  assert.deepEqual(continuationRequestedFileReads({ pendingOutput: {
    requestedFileReads: ["./src/example.ts", "src/example.ts", "src/other.ts#L1-L20", ""]
  } }), ["src/example.ts", "src/other.ts#L1-L20"]);
  assert.deepEqual(continuationRequestedFileReads({ pendingOutput: null }), []);
});

test("verification identity changes after the latest governed write", () => {
  const before = verificationWriteSubject([{ type: "file_write", path: "src/example.ts", nextHash: "before" }]);
  const after = verificationWriteSubject([
    { type: "file_write", path: "src/example.ts", nextHash: "before" },
    { type: "file_write", path: "src/example.ts", nextHash: "after" }
  ]);
  assert.ok(before);
  assert.ok(after);
  assert.notEqual(after, before, "A pre-latest-change verification artifact cannot keep the same idempotency subject");
  assert.equal(verificationWriteSubject([{ type: "file_read", path: "src/example.ts" }]), undefined);
});

test("project-native verification commands bind to governed postimages", () => {
  assert.equal(isVerificationCommand("python3 -m unittest discover -s tests"), true);
  assert.equal(isVerificationCommand("python3 -m compileall -q roles/example/files"), true);
  assert.equal(isVerificationCommand("git diff --check"), true);
  assert.equal(isVerificationCommand("xcrun swiftc main.swift -o app"), true);
  assert.equal(isVerificationCommand("npm run agentflow -- status --run example"), false);
});

test("already-allowed Node test bootstrap recipes remain verification, never shell or loader authority", () => {
  const recipe = 'env AGENTFLOW_QUEUE_LINEAGE_PG_TEST=1 node --import ./scripts/test-environment.mjs --import tsx --test packages/storage/src/queue-lineage.test.ts';
  assert.equal(isVerificationCommand(recipe), true);
  assert.equal(isVerificationCommand('node --import tsx --test source.test.ts'), true);
  for (const command of ['env NODE_OPTIONS=--inspect node --test source.test.ts', 'env LD_PRELOAD=module node --test source.test.ts',
    'env PATH=other node --test source.test.ts', 'env FLAG=1 node --import tsx -e code',
    'node --import tsx script.ts', 'node --import tsx --eval code --test source.test.ts', recipe + '; other', recipe + '\nother']) {
    assert.equal(isVerificationCommand(command), false, command);
  }
});

test("exact project verification wrappers invalidate evidence without classifying arbitrary Python effects", () => {
  const command = "python3 scripts/check_source.py --group portable";
  const profile = { kind: "container", platform: "linux/arm64",
    image: "example.test/checks@sha256:" + "a".repeat(64), source_paths: ["src"],
    readiness: [{ argv: ["python3", "--version"] }],
    verification: [{ commands: [command], format: "pytest", minimum_tests: 1 }] };
  const project = projectConfigSchema.parse({ project: { name: "Synthetic declarations" },
    execution: { environments: { profiles: { checks: profile }, selectors: [{ command, profile: "checks" }] } },
    actions: { allowed_commands: [command, "python3 scripts/publish.py"] } });
  assert.equal(isVerificationCommand(command), false, "The fixture reproduces the custom-wrapper classification gap");
  assert.equal(isVerificationCommand(command, project), true);
  for (const other of ["python3 scripts/publish.py", command + " --other", "python3 scripts/check_source.py --group native",
    command + "; other", command + "\nother", command + " | other", command + " $(other)"]) {
    assert.equal(isVerificationCommand(other, project), false, other);
  }
  const onlyAllowed = projectConfigSchema.parse({ project: { name: "Synthetic allowlist" }, actions: { allowed_commands: [command] } });
  assert.equal(isVerificationCommand(command, onlyAllowed), false, "Command permission is not a verification declaration");
  const selectorOnly = structuredClone(project); selectorOnly.execution.environments!.profiles.checks!.verification = [];
  assert.equal(isVerificationCommand(command, selectorOnly), false, "Environment selection alone is not a test contract");
});

test("declared verification uses the selected profile and honors workflow and stage selectors", () => {
  const command = "python3 scripts/check_source.py --group portable";
  const profile = { kind: "container", platform: "linux/arm64",
    image: "example.test/checks@sha256:" + "b".repeat(64), source_paths: ["src"],
    readiness: [{ argv: ["python3", "--version"] }],
    verification: [{ commands: [command], format: "pytest", minimum_tests: 1 }] };
  const project = projectConfigSchema.parse({ project: { name: "Synthetic selection" }, execution: { environments: {
    profiles: { selected: { ...profile, verification: [] }, reviewed: profile }, default_profile: "selected",
    selectors: [{ command, profile: "reviewed", workflow: "source-repair", stage: "verify" }] } } });
  assert.equal(isVerificationCommand(command, project), false, "An unselected profile cannot reclassify a command");
  assert.equal(isVerificationCommand(command, project, { runId: "fixture", workflowId: "source-repair", stageId: "verify" }), true);
  assert.equal(isVerificationCommand(command, project, { runId: "fixture", workflowId: "source-repair", stageId: "repair" }), false);
  const baselineOnly = structuredClone(project); baselineOnly.execution.environments!.default_profile = undefined;
  baselineOnly.execution.environments!.selectors = []; baselineOnly.execution.environments!.baseline_profile = "reviewed";
  assert.equal(isVerificationCommand(command, baselineOnly), false, "Source-preparation baseline profiles are not command fallbacks");
});

test("literal action verification recipes remain independent of command permission and reject glob declarations", () => {
  const command = "python3 scripts/check_source.py --group portable";
  const recipe = { source_paths: ["src"], test_paths: ["tests"], commands: [command] };
  const project = projectConfigSchema.parse({ project: { name: "Synthetic recipes" },
    actions: { allowed_commands: [], verification_recipes: [recipe] } });
  assert.equal(isVerificationCommand(command, project), true, "Classification does not grant otherwise absent command permission");
  const wildcard = structuredClone(project); wildcard.actions.verification_recipes![0]!.commands = ["python3 scripts/check_source.py *"];
  assert.equal(isVerificationCommand(command, wildcard), false);
  assert.equal(isVerificationCommand("python3 scripts/check_source.py *", wildcard), false);
  const unsafe = structuredClone(project); unsafe.actions.verification_recipes![0]!.commands = ["env PATH=other python3 scripts/check_source.py", "node --eval code"];
  assert.equal(isVerificationCommand("env PATH=other python3 scripts/check_source.py", unsafe), false);
  assert.equal(isVerificationCommand("node --eval code", unsafe), false);
});
