import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { clearEgressLog, readEgressLog } from "./egress-log.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { StageExecutionInput } from "./types.js";

const stage: StageExecutionInput = {
  runId: "synthetic-run", taskId: "synthetic-task", stageId: "verify", workflowId: "synthetic-workflow",
  projectConfig: projectConfigSchema.parse({ project: { name: "synthetic", root: "." } }),
  workflowTask: "synthetic request", agentId: "test-engineer", agentName: "Test", agentPrompt: "private-prompt-sentinel",
  stageGoal: "synthetic verification", compiledBrief: "private-source-sentinel", priorReceipts: [], modelOverride: "synthetic-stage-model"
};

test("compatible dispatch audits stage and summary recipients, failures and usage without hidden HTTP retries or bodies", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "compatible-egress-"));
  const previousFetch = globalThis.fetch;
  const names = ["AGENTFLOW_EGRESS_LOG_DIR", "SYNTHETIC_EGRESS_KEY", "SYNTHETIC_EGRESS_MODEL", "SYNTHETIC_EGRESS_MODEL_FAST", "SYNTHETIC_EGRESS_BASE_URL"];
  const previous = names.map(name => process.env[name]);
  process.env.AGENTFLOW_EGRESS_LOG_DIR = directory;
  process.env.SYNTHETIC_EGRESS_KEY = "synthetic-key-sentinel";
  process.env.SYNTHETIC_EGRESS_MODEL = "synthetic-summary-model";
  process.env.SYNTHETIC_EGRESS_MODEL_FAST = "synthetic-summary-model";
  process.env.SYNTHETIC_EGRESS_BASE_URL = "https://synthetic.invalid/v1";
  try {
    for (const operation of ["stage", "summary"] as const) {
      for (const status of [200, 402, 429, 503]) {
        clearEgressLog();
        const requests: Array<{url:string; model:string}> = [];
        globalThis.fetch = async (input, init) => {
          const url = String(input);
          assert.equal(url, "https://synthetic.invalid/v1/chat/completions");
          const request = JSON.parse(String(init?.body));
          requests.push({ url, model: request.model });
          const artifact = operation === "stage"
            ? { outcome: "completed", summary: "synthetic completion", findings: [], nextAction: "none", requestedCommands: [], requestedFileWrites: [] }
            : { summary: "synthetic summary", keyFacts: [], likelyUseWhen: [] };
          return new Response(JSON.stringify(status === 200
            ? { id: "synthetic-response", choices: [{ message: { content: JSON.stringify(artifact) } }], usage: { prompt_tokens: 11, completion_tokens: 7 } }
            : { error: { message: "private-response-sentinel token=synthetic-key-sentinel", type: "synthetic" } }),
          { status, headers: { "content-type": "application/json", "retry-after": "0" } });
        };
        const provider = new OpenAICompatibleProvider({ id: "synthetic-compatible", baseUrlEnv: "SYNTHETIC_EGRESS_BASE_URL", modelEnv: "SYNTHETIC_EGRESS_MODEL", apiKeyEnv: "SYNTHETIC_EGRESS_KEY" });
        const invoke = () => operation === "stage" ? provider.executeStage(stage) : provider.summarizeFile({
          sourceUri: "private-source-uri-sentinel", content: "private-source-sentinel", deterministicSummary: "private-summary-sentinel"
        });
        if (status === 200) await invoke();
        else await assert.rejects(invoke);
        assert.equal(requests.length, 1, `${operation}/${status} must leave retries to the executor`);
        const entries = readEgressLog();
        assert.equal(entries.length, 1);
        const entry = entries[0];
        assert.equal(entry.host, "synthetic.invalid");
        assert.equal(entry.operation, operation);
        assert.equal(entry.providerId, "synthetic-compatible");
        assert.equal(entry.model, requests[0].model);
        assert.equal(entry.model, operation === "stage" ? "synthetic-stage-model" : "synthetic-summary-model");
        if (operation === "stage") {
          assert.equal(entry.runId, stage.runId); assert.equal(entry.taskId, stage.taskId);
          assert.equal(entry.stageId, stage.stageId); assert.equal(entry.workflowId, stage.workflowId);
        } else {
          assert.equal(entry.runId, undefined); assert.equal(entry.taskId, undefined);
        }
        if (status === 200) {
          assert.equal(entry.promptTokens, 11); assert.equal(entry.completionTokens, 7); assert.equal(entry.error, undefined);
        } else {
          assert.equal(entry.statusCode, status);
          assert.equal(entry.error, status === 402 ? "account_quota" : status === 429 ? "rate_limited" : "provider_outage");
        }
      }
    }
    const persisted = await fs.readFile(path.join(directory, "egress.jsonl"), "utf8");
    assert.equal(persisted.trim().split("\n").length, 8);
    assert.doesNotMatch(persisted, /private-|key-sentinel/);
  } finally {
    globalThis.fetch = previousFetch;
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    clearEgressLog();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("summary refinement rejects malformed and blank output with one body-free failure observation", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "invalid-summary-egress-"));
  const previousFetch = globalThis.fetch;
  const names = ["SYNTHETIC_SUMMARY_BASE", "SYNTHETIC_SUMMARY_MODEL", "SYNTHETIC_SUMMARY_MODEL_FAST", "AGENTFLOW_EGRESS_LOG_DIR"];
  const previous = names.map(name => process.env[name]);
  process.env.AGENTFLOW_EGRESS_LOG_DIR = directory;
  process.env.SYNTHETIC_SUMMARY_BASE = "https://synthetic.invalid/v1";
  process.env.SYNTHETIC_SUMMARY_MODEL = process.env.SYNTHETIC_SUMMARY_MODEL_FAST = "synthetic-summary-model";
  try {
    for (const content of ["null", "{}", "[]", "not-json", '{"summary":false}', '{"summary":""}', '{"summary":" \\n\\t"}', '{"keyFacts":["private-body-sentinel"]}']) {
      let calls = 0;
      clearEgressLog();
      globalThis.fetch = async (input) => {
        assert.equal(String(input), "https://synthetic.invalid/v1/chat/completions"); calls++;
        return new Response(JSON.stringify({ id: "synthetic-response", choices: [{ message: { content } }],
          usage: { prompt_tokens: 13, completion_tokens: 5 } }), { headers: { "content-type": "application/json" } });
      };
      const provider = new OpenAICompatibleProvider({ id: "synthetic-compatible", baseUrlEnv: names[0], modelEnv: names[1] });
      await assert.rejects(provider.summarizeFile({ sourceUri: "private-source-sentinel", content: "private-body-sentinel", deterministicSummary: "existing deterministic summary" }),
        (error: any) => error.code === "PROVIDER_SUMMARY_INVALID" && error.retryable === false && !/private-/u.test(error.message));
      assert.equal(calls, 1);
      const entries = readEgressLog();
      assert.equal(entries.length, 1); assert.equal(entries[0].operation, "summary");
      assert.equal(entries[0].error, "invalid_output"); assert.equal(entries[0].model, "synthetic-summary-model");
      assert.equal(entries[0].promptTokens, 13); assert.equal(entries[0].completionTokens, 5);
      assert.doesNotMatch(JSON.stringify(entries), /private-|not-json/);
    }
    const persisted = await fs.readFile(path.join(directory, "egress.jsonl"), "utf8");
    assert.equal(persisted.trim().split("\n").length, 8);
    assert.doesNotMatch(persisted, /private-|not-json/);
  } finally {
    globalThis.fetch = previousFetch;
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    clearEgressLog();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
