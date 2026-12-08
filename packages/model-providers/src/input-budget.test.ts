import test from "node:test";
import assert from "node:assert/strict";
import { executeWithProviderFallback, ProviderExecutionError, resetProviderFallbackCircuits } from "./fallback.js";
import { fitStageInputToBudget, type StageInputBudgetResult } from "./input-budget.js";
import type { ModelProvider, StageExecutionInput } from "./types.js";

const essentials = {
  runId: "run-1", taskId: "task-1", workflowId: "build-feature", stageId: "implement", agentId: "implementation-agent", agentName: "Implementation",
  workflowTask: "Implement the synthetic roadmap item.", agentPrompt: "You implement scoped changes.", stageGoal: "Make the change and verify it.",
  compiledBrief: "brief ".repeat(500), acceptanceContract: { sourcePaths: ["src/a.ts"] }, requiredVerificationCommands: ["npm test"],
  projectConfig: { project: { name: "synthetic" } }
} as unknown as StageExecutionInput;
const read = (path: string, chars: number) => ({ path, content: "r".repeat(chars), truncated: false, sha256: "a".repeat(64) });

function withLimit<T>(limit: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS, budget = process.env.AGENTFLOW_STAGE_INPUT_BUDGET_CHARS;
  process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS = limit; delete process.env.AGENTFLOW_STAGE_INPUT_BUDGET_CHARS;
  return run().finally(() => {
    if (previous === undefined) delete process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS; else process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS = previous;
    if (budget !== undefined) process.env.AGENTFLOW_STAGE_INPUT_BUDGET_CHARS = budget;
  });
}

test("an oversized input is trimmed under budget, superseded reads first, and the trim is reported before the provider runs", async () => {
  resetProviderFallbackCircuits();
  await withLimit("100000", async () => {
    const input = { ...essentials, priorReceipts: [], fileReads: [read("ROADMAP.md#L1-L180", 40_000), read("src/big.ts", 30_000), read("ROADMAP.md#L181-L340", 20_000), read("src/a.ts", 15_000)],
      priorStageArtifacts: [{ stageId: "architecture", agentId: "technical-architect", summary: "Plan: change src/a.ts.", artifact: { plan: "p".repeat(5_000) } }] } as StageExecutionInput;
    const events: string[] = []; let reported: StageInputBudgetResult | undefined; let seen: StageExecutionInput | undefined;
    const provider: ModelProvider = { id: "primary", executeStage: async (stage) => { events.push("provider"); seen = stage; return { summary: "done", artifact: {} }; } } as ModelProvider;
    const factory = Object.assign(() => provider, { onInputTrimmed: (result: StageInputBudgetResult) => { events.push("trimmed"); reported = result; } });
    await executeWithProviderFallback({ providerId: "primary", stageInput: input, providerFactory: factory, circuitStatePath: null, delay: async () => undefined });
    assert.deepEqual(events, ["trimmed", "provider"]);
    assert.ok(reported!.beforeChars > 100_000 && reported!.afterChars <= 90_000, JSON.stringify({ before: reported!.beforeChars, after: reported!.afterChars }));
    assert.deepEqual(reported!.trims[0], { section: "fileReads", key: "ROADMAP.md#L1-L180", removedChars: 40_000, reason: "superseded" });
    assert.match(seen!.fileReads![0]!.content, /Omitted to fit the stage input budget \(40000 characters\)\. Read ROADMAP\.md again/u);
    assert.equal(seen!.fileReads![3]!.content.length, 15_000, "the most recent read is kept");
    for (const key of ["workflowTask", "agentPrompt", "stageGoal", "compiledBrief", "acceptanceContract", "requiredVerificationCommands", "projectConfig"] as const)
      assert.deepEqual(seen![key], input[key], key);
    assert.equal(input.fileReads![0]!.content.length, 40_000, "the caller's input is not mutated");
  });
});

test("essential sections are never trimmed, and prior-stage summaries survive when their artifacts are dropped", () => {
  const input = { ...essentials, compiledBrief: "b".repeat(50_000), priorReceipts: [], fileReads: [read("src/x.ts", 10_000)],
    priorStageArtifacts: [{ stageId: "architecture", agentId: "technical-architect", summary: "Keep me.", artifact: { plan: "p".repeat(10_000) } }] } as StageExecutionInput;
  const fitted = fitStageInputToBudget(input, 20_000);
  assert.equal(fitted.input.compiledBrief, input.compiledBrief);
  assert.equal(fitted.input.priorStageArtifacts![0]!.summary, "Keep me.");
  assert.deepEqual(fitted.trims.map((trim) => trim.section).sort(), ["fileReads", "priorStageArtifacts"]);
  assert.ok(fitted.afterChars > 20_000, "it cannot fit without touching essentials, so it stays over");
});

test("an input that cannot be trimmed enough fails before any provider call and names the largest sections", async () => {
  resetProviderFallbackCircuits();
  await withLimit("10000", async () => {
    let calls = 0; let trimmed = 0;
    const factory = Object.assign(() => { calls++; return { id: "primary", executeStage: async () => ({ summary: "", artifact: {} }) } as unknown as ModelProvider; },
      { onInputTrimmed: () => { trimmed++; } });
    await assert.rejects(executeWithProviderFallback({ providerId: "primary", stageInput: { ...essentials, compiledBrief: "x".repeat(20_000), priorReceipts: [], fileReads: [read("src/x.ts", 5_000)] } as StageExecutionInput,
      providerFactory: factory, circuitStatePath: null, delay: async () => undefined }),
    (error: unknown) => error instanceof ProviderExecutionError && error.kind === "input_too_large"
      && /after trimming \d+ characters of re-fetchable context; largest sections: compiledBrief 2\d{4}/u.test(error.message));
    assert.equal(calls, 0); assert.equal(trimmed, 1);
  });
});

test("an input within budget is passed through untouched", () => {
  const input = { ...essentials, priorReceipts: [], fileReads: [read("src/x.ts", 1_000)] } as StageExecutionInput;
  const fitted = fitStageInputToBudget(input, 1_000_000);
  assert.equal(fitted.input, input); assert.deepEqual(fitted.trims, []);
});
