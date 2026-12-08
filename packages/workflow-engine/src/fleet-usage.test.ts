import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readFleetUsageReceipts } from "../../fleet-model-gateway/src/index.js";
import type { StageExecutionInput } from "../../model-providers/src/types.js";
import { recordDirectProviderUsage } from "./fleet-usage.js";

test("direct provider attempts enter the fleet ledger once without prompt bodies", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-direct-usage-"));
  const ledger = path.join(directory, "usage.jsonl");
  const previous = process.env.AGENTFLOW_FLEET_USAGE_LEDGER;
  process.env.AGENTFLOW_FLEET_USAGE_LEDGER = ledger;
  try {
    const stage = { runId: "run", taskId: "task", workflowId: "build-feature", stageId: "plan", projectConfig: { project: { name: "private-project" } } } as StageExecutionInput;
    const attempts = [{ provider: "anthropic", model: "claude", attempt: 0, attemptId: "attempt", latencyMs: 7, outcome: "completed" as const }];
    const input = { stage, attempts, output: { summary: "secret output", artifact: { model: "claude" }, usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }, latencyMs: 20 };
    assert.equal(await recordDirectProviderUsage(input), 1);
    assert.equal(await recordDirectProviderUsage(input), 0);
    const receipts = await readFleetUsageReceipts(ledger);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].latencyMs, 7);
    assert.deepEqual({ provider: receipts[0]?.provider, input: receipts[0]?.inputTokens, output: receipts[0]?.outputTokens }, { provider: "anthropic", input: 10, output: 4 });
    assert.doesNotMatch(JSON.stringify(receipts), /secret output|private-project/);
  } finally {
    if (previous === undefined) delete process.env.AGENTFLOW_FLEET_USAGE_LEDGER;
    else process.env.AGENTFLOW_FLEET_USAGE_LEDGER = previous;
  }
});

test("skipped routes do not shift completed usage and cached or reasoning tokens are retained", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-skipped-usage-"));
  const ledger = path.join(directory, "usage.jsonl");
  const names = ["AGENTFLOW_FLEET_USAGE_LEDGER", "AGENTFLOW_FLEET_USAGE_DIRECT"];
  const previous = names.map(name => process.env[name]);
  process.env.AGENTFLOW_FLEET_USAGE_LEDGER = ledger;
  delete process.env.AGENTFLOW_FLEET_USAGE_DIRECT;
  try {
    const stage = { runId: "synthetic-run", taskId: "synthetic-task", workflowId: "build-feature", stageId: "verify", projectConfig: { project: { name: "synthetic" } } } as StageExecutionInput;
    const attempts = [
      { provider: "unavailable", attempt: 0, attemptId: "skip", outcome: "skipped" as const },
      { provider: "synthetic", attempt: 0, attemptId: "failed", outcome: "failed" as const },
      { provider: "synthetic", attempt: 1, attemptId: "completed", outcome: "completed" as const }
    ];
    assert.equal(await recordDirectProviderUsage({ stage, attempts, latencyMs: 7,
      output: { summary: "synthetic", artifact: { model: "synthetic-model" },
        usage: { inputTokens: 10, cachedInputTokens: 2, reasoningTokens: 3, outputTokens: 4, totalTokens: 14, costUsd: 0.015 } } }), 2);
    const receipts = await readFleetUsageReceipts(ledger);
    assert.deepEqual(receipts.map(receipt => receipt.id), ["direct:failed", "direct:completed"]);
    assert.equal(receipts[0].estimatedCostUsd, undefined, "Missing failed-attempt cost stays unknown");
    assert.equal(receipts[1].inputTokens, 10); assert.equal(receipts[1].cachedInputTokens, 2);
    assert.equal(receipts[1].reasoningTokens, 3); assert.equal(receipts[1].outputTokens, 4);
    assert.equal(receipts[1].estimatedCostUsd, 0.015);
    assert.equal(await recordDirectProviderUsage({ stage, latencyMs: 9, attempts: [
      { provider: "synthetic", attempt: 0, attemptId: "final-failure", outcome: "failed" },
      { provider: "unavailable", attempt: 0, attemptId: "trailing-skip", outcome: "skipped" }
    ] }), 1);
    const final = (await readFleetUsageReceipts(ledger)).find(receipt => receipt.id === "direct:final-failure");
    assert.equal(final?.latencyMs, 9, "Trailing skipped routes cannot discard the failure's fallback latency");
  } finally {
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    await fs.rm(directory, { recursive: true, force: true });
  }
});
