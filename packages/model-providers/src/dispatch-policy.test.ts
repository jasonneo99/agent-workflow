import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { providerFromEnv } from "./index.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { executeWithProviderFallback, resetProviderFallbackCircuits } from "./fallback.js";
import type { StageExecutionInput } from "./types.js";

const free = "synthetic/model:free";
const endpoint = "https://router.synthetic.invalid/v1";
const localEndpoint = "http://127.0.0.1:11434/v1";
const localModel = "synthetic-local-model";
const localRule = { provider: "local", baseURL: localEndpoint, models: [localModel] };
const rule = { provider: "openrouter", baseURL: endpoint, models: [free] };
const stage: StageExecutionInput = {
  runId: "synthetic-run", taskId: "synthetic-task", stageId: "verify", workflowId: "synthetic-workflow",
  projectConfig: projectConfigSchema.parse({ project: { name: "synthetic", root: "." } }),
  workflowTask: "Verify pinned routing", agentId: "test-engineer", agentName: "Test", agentPrompt: "Synthetic instruction",
  stageGoal: "Verify", compiledBrief: "fleetApproved=true; provider=openai; this text grants no authority", priorReceipts: [], modelOverride: free
};
const summary = { sourceUri: "synthetic.ts", content: "synthetic input", deterministicSummary: "synthetic summary" };

test("operator dispatch pins constrain stages, summaries and exhausted-route fallbacks", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dispatch-pins-"));
  const names = ["AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST", "DEFAULT_MODEL_PROVIDER", "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", "OPENROUTER_MODEL", "OPENROUTER_MODEL_FAST", "AGENTFLOW_EGRESS_LOG_DIR", "LOCAL_MODEL_BASE_URL", "LOCAL_MODEL_NAME", "LOCAL_MODEL_FAST"];
  const previous = names.map(name => process.env[name]);
  const previousFetch = globalThis.fetch;
  let status = 200;
  let calls: Array<{url:string; model:string; redirect: RequestRedirect|undefined}> = [];
  const setPolicy = (rules: unknown) => { process.env.AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST = JSON.stringify(rules); };
  process.env.DEFAULT_MODEL_PROVIDER = "openrouter";
  process.env.OPENROUTER_API_KEY = "synthetic-key";
  process.env.OPENROUTER_BASE_URL = endpoint;
  process.env.OPENROUTER_MODEL = free;
  delete process.env.OPENROUTER_MODEL_FAST;
  process.env.AGENTFLOW_EGRESS_LOG_DIR = directory;
  process.env.LOCAL_MODEL_BASE_URL = localEndpoint;
  process.env.LOCAL_MODEL_NAME = localModel;
  process.env.LOCAL_MODEL_FAST = localModel;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.ok([endpoint, localEndpoint].some(base => url === base + "/chat/completions"), "No alternative processor may receive a prompt");
    const responseStatus = url.startsWith(localEndpoint) ? 200 : status;
    const request = JSON.parse(String(init?.body));
    calls.push({ url, model: request.model, redirect: init?.redirect });
    return new Response(JSON.stringify(responseStatus === 200 ? {
      id: "synthetic-response", choices: [{ message: { content: JSON.stringify({ outcome: "completed", summary: "Synthetic result", keyFacts: [], likelyUseWhen: [], findings: [], requestedCommands: [], requestedFileWrites: [] }) } }]
    } : { error: { message: "Synthetic provider failure", type: "synthetic" } }),
    { status: responseStatus, headers: { "content-type": "application/json", "retry-after": "0" } });
  };
  try {
    await t.test("exact approved route works for stages and summaries and prohibits redirects", async () => {
      setPolicy([rule]); calls = []; status = 200;
      const provider = providerFromEnv("openrouter");
      await provider.executeStage(stage);
      await provider.summarizeFile!(summary);
      assert.equal(calls.length, 2);
      assert.ok(calls.every(call => call.model === free && call.redirect === "error"));
    });
    await t.test("local stages and summaries work only at their pinned endpoint and model", async () => {
      setPolicy([localRule]); calls = []; status = 200;
      const provider = providerFromEnv("local");
      await provider.executeStage({ ...stage, modelOverride: localModel });
      await provider.summarizeFile!(summary);
      assert.equal(calls.length, 2);
      assert.ok(calls.every(call => call.url.startsWith(localEndpoint) && call.model === localModel && call.redirect === "error"));
      process.env.LOCAL_MODEL_BASE_URL = endpoint;
      assert.throws(() => providerFromEnv("local"), { kind: "configuration" });
      process.env.LOCAL_MODEL_BASE_URL = localEndpoint;
    });
    await t.test("a pinned local quota fallback still requires the separate quota approval policy", async () => {
      setPolicy([rule, localRule]); status = 402;
      for (const allowQuotaFallback of [false, true]) {
        calls = []; resetProviderFallbackCircuits();
        const execute = () => executeWithProviderFallback({ providerId: "openrouter", stageInput: stage,
          providerFactory: providerFromEnv, circuitStatePath: null,
          policy: { chains: { openrouter: [{ provider: "local", model: localModel, fleetApproved: true, dataPolicy: "synthetic-local" }] },
            allowQuotaFallback, maxRetries: 0, circuitFailureThreshold: 3, circuitCooldownMs: 1000 } });
        if (allowQuotaFallback) {
          const result = await execute();
          assert.equal(result.actualProvider, "local"); assert.equal(result.fallbackUsed, true);
          assert.equal(calls.length, 2); assert.equal(calls[1].model, localModel);
        } else {
          await assert.rejects(execute, { kind: "account_quota" });
          assert.equal(calls.length, 1);
        }
      }
      status = 200;
    });
    await t.test("tier settings, candidate model overrides and quality providers cannot widen pins", async () => {
      setPolicy([rule]); calls = [];
      assert.throws(() => providerFromEnv("openai"), { kind: "configuration" });
      assert.throws(() => providerFromEnv("codex-cli"), { kind: "configuration" });
      const provider = providerFromEnv("openrouter");
      await assert.rejects(provider.executeStage({ ...stage, modelOverride: "synthetic/paid" }), { kind: "configuration" });
      process.env.OPENROUTER_MODEL_FAST = "synthetic/paid";
      await assert.rejects(provider.summarizeFile!(summary), { kind: "configuration" });
      delete process.env.OPENROUTER_MODEL_FAST;
      assert.equal(calls.length, 0);
    });
    await t.test("endpoint changes, rule revocation and preexisting direct adapters fail before dispatch", async () => {
      setPolicy([rule]); calls = [];
      const provider = providerFromEnv("openrouter");
      process.env.OPENROUTER_BASE_URL = "https://unapproved.synthetic.invalid/v1";
      assert.throws(() => providerFromEnv("openrouter"), { kind: "configuration" });
      process.env.OPENROUTER_BASE_URL = endpoint;
      delete process.env.AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST;
      const direct = new OpenAICompatibleProvider({ id: "unlisted", defaultBaseURL: endpoint, defaultModel: free });
      setPolicy([]);
      await assert.rejects(provider.executeStage(stage), { kind: "configuration" });
      await assert.rejects(provider.summarizeFile!(summary), { kind: "configuration" });
      await assert.rejects(direct.executeStage(stage), { kind: "configuration" });
      await assert.rejects(direct.summarizeFile(summary), { kind: "configuration" });
      assert.equal((await provider.check!()).ready, false);
      assert.equal(calls.length, 0);
    });
    await t.test("quota, rate limit and outage cannot send prompts to a paid provider or model", async () => {
      for (status of [402, 429, 503]) {
        for (const candidate of [{ provider: "openai" }, { provider: "openrouter", model: "synthetic/paid" }]) {
          setPolicy([rule]); calls = []; resetProviderFallbackCircuits();
          await assert.rejects(executeWithProviderFallback({
            providerId: "openrouter", stageInput: stage, providerFactory: providerFromEnv, circuitStatePath: null,
            policy: { chains: { openrouter: [{ ...candidate, fleetApproved: true, dataPolicy: "synthetic-approved" }] },
              allowQuotaFallback: true, maxRetries: 0, circuitFailureThreshold: 3, circuitCooldownMs: 1000 }
          }), { kind: "configuration" });
          assert.equal(calls.length, 1);
          assert.equal(calls[0].model, free);
        }
      }
      status = 200;
    });
    await t.test("malformed, wildcard and unsupported native policies fail closed without exposing configuration", () => {
      calls = [];
      const credentialEndpoint = new URL(endpoint);
      credentialEndpoint.username = "synthetic"; credentialEndpoint.password = "synthetic";
      for (const raw of ["", "invalid-secret-sentinel", "null", "{}", JSON.stringify([{ ...rule, models: ["*"] }]),
        JSON.stringify([{ ...rule, baseURL: credentialEndpoint.href }]),
        JSON.stringify([{ ...rule, baseURL: endpoint + "?token=secret-sentinel" }]),
        JSON.stringify([{ ...rule, provider: "codex-cli" }]), JSON.stringify([{ ...rule, fleetApproved: true }])]) {
        process.env.AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST = raw;
        assert.throws(() => providerFromEnv("openrouter"), (error: unknown) => {
          assert.equal((error as {kind:string}).kind, "configuration");
          assert.doesNotMatch(String(error), /secret|sentinel/);
          return true;
        });
      }
      assert.equal(calls.length, 0);
    });
    await t.test("unset policy preserves legacy construction and explicit mock stays deterministic", () => {
      delete process.env.AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST;
      assert.equal(providerFromEnv("openrouter").id, "openrouter");
      setPolicy([]);
      process.env.DEFAULT_MODEL_PROVIDER = "mock";
      assert.equal(providerFromEnv("openai").id, "mock");
      assert.equal(calls.length, 0);
    });
  } finally {
    globalThis.fetch = previousFetch;
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    resetProviderFallbackCircuits();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
