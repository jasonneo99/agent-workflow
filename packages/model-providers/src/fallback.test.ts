import test from "node:test";
import { APIConnectionTimeoutError, APIUserAbortError } from "openai";
import assert from "node:assert/strict";
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyProviderFailure, executeWithProviderFallback, ProviderExecutionError, redactProviderDetail, resetProviderFallbackCircuits, type ProviderFallbackPolicy } from "./fallback.js";
import type { ModelProvider, StageExecutionInput } from "./types.js";

const stageInput = { runId: "run-1", taskId: "task-1", workflowId: "build-feature", stageId: "build", agentId: "implementation-agent", modelTier: "standard" } as StageExecutionInput;
const policy = (chains: ProviderFallbackPolicy["chains"], overrides: Partial<ProviderFallbackPolicy> = {}): ProviderFallbackPolicy => ({ chains, maxRetries: 1, circuitFailureThreshold: 3, circuitCooldownMs: 60_000, allowQuotaFallback: false, ...overrides });
const success = (id: string, model = "model-a"): ModelProvider => ({ id, async executeStage() { return { summary: "ok", artifact: { provider: id, model } }; } });
const failure = (id: string, error: Error, counter?: { calls: number }): ModelProvider => ({ id, async executeStage() { if (counter) counter.calls += 1; throw error; } });

test('primary execution preserves the model explicitly selected by routing',async()=>{
 resetProviderFallbackCircuits();let observed:string|undefined;
 await executeWithProviderFallback({providerId:'primary',stageInput:{...stageInput,modelOverride:'selected-model'},policy:policy({}),circuitStatePath:null,
  providerFactory:()=>({id:'primary',async executeStage(input){observed=input.modelOverride;return {summary:'ok',artifact:{}};}})});
 assert.equal(observed,'selected-model');
});
test('an exhausted account is skipped by subsequent calls while approved fallback continues',async()=>{
 resetProviderFallbackCircuits();const counter={calls:0};
 const input={providerId:'exhausted',stageInput,policy:policy({exhausted:[{provider:'funded',fleetApproved:true,dataPolicy:'approved'}]},{allowQuotaFallback:true}),circuitStatePath:null,now:()=>1000,
  providerFactory:(id:string)=>id==='exhausted'?failure(id,new ProviderExecutionError('account_quota','Quota exhausted'),counter):success(id)};
 assert.equal((await executeWithProviderFallback(input)).actualProvider,'funded');
 const next=await executeWithProviderFallback(input);
 assert.equal(next.actualProvider,'funded');assert.equal(counter.calls,1);
 assert.equal(next.attempts[0].outcome,'skipped');
});
test('quota cooldown retains fallback approval requirements after process state is reloaded',async()=>{
 resetProviderFallbackCircuits();const directory=await fs.mkdtemp(path.join(os.tmpdir(),'provider-quota-'));
 const statePath=path.join(directory,'circuits.json');let backupCalls=0;
 const input={providerId:'exhausted',stageInput,policy:policy({exhausted:[{provider:'unapproved'}]},{allowQuotaFallback:true}),circuitStatePath:statePath,now:()=>1000,
  providerFactory:(id:string)=>id==='exhausted'?failure(id,new ProviderExecutionError('account_quota','Quota exhausted')):{id,async executeStage(){backupCalls++;return {summary:'ok',artifact:{}};}}};
 try{
  await assert.rejects(executeWithProviderFallback(input),{kind:'account_quota'});
  resetProviderFallbackCircuits();
  await assert.rejects(executeWithProviderFallback(input),{kind:'account_quota'});
  assert.equal(backupCalls,0);
 }finally{await fs.rm(directory,{recursive:true,force:true});resetProviderFallbackCircuits();}
});

test("separate calls in the same stage retain distinct invocation identities and direct latency", async () => {
  resetProviderFallbackCircuits();
  const input = { providerId: "mock", stageInput, policy: policy({}), providerFactory: () => success("mock") };
  const first = await executeWithProviderFallback(input);
  const second = await executeWithProviderFallback(input);
  assert.notEqual(first.attempts[0].attemptId, second.attempts[0].attemptId);
  assert.equal(typeof first.attempts[0].latencyMs, "number");
  assert.ok(first.attempts[0].latencyMs! >= 0);
});

test("provider failures are classified without preserving provider response bodies", () => {
  assert.equal(classifyProviderFailure({ status: 401, message: "secret response" }).kind, "authentication");
  assert.equal(classifyProviderFailure({ status: 429, code: "insufficient_quota" }).kind, "account_quota");
  assert.equal(classifyProviderFailure({ status: 429, message: "rate limit" }).kind, "rate_limited");
  assert.equal(classifyProviderFailure({ status: 404, message: "model not found" }).kind, "model_unavailable");
  assert.equal(classifyProviderFailure({ code: "ECONNREFUSED" }).kind, "provider_outage");
  assert.equal(classifyProviderFailure(new Error("Connection error.")).kind, "provider_outage");
  assert.equal(classifyProviderFailure({ status: 401, message: "secret response" }).message.includes("secret"), false);
});

test("typed Codex diagnostics preserve only category and digest while retrying transient failures", async () => {
  resetProviderFallbackCircuits();
  const transient = Object.assign(new Error("must not persist /Users/example/private token=secret"), {
    code: "CODEX_CLI_EXIT_1",
    retryable: true,
    diagnostic: { source: "codex-cli", category: "transport", digest: "a".repeat(64), retryable: true, exitCode: 1 }
  });
  const classified = classifyProviderFailure(transient);
  assert.equal(classified.kind, "provider_outage");
  assert.match(classified.message, /transport.*diagnostic a{12}/iu);
  assert.doesNotMatch(classified.message, /Users|private|secret/iu);

  let calls = 0;
  const result = await executeWithProviderFallback({
    providerId: "codex-cli",
    stageInput,
    policy: policy({}),
    providerFactory: () => ({ id: "codex-cli", async executeStage() { calls += 1; if (calls === 1) throw transient; return { summary: "ok", artifact: {} }; } }),
    delay: async () => undefined,
    circuitStatePath: null
  });
  assert.equal(calls, 2);
  assert.equal(result.attempts.length, 2);
  assert.match(result.attempts[0]?.reason ?? "", /diagnostic a{12}/iu);
});

test("typed non-transient Codex diagnostics do not retry or expose raw output", async () => {
  resetProviderFallbackCircuits();
  let calls = 0;
  const failure = Object.assign(new Error("invalid output schema at /Users/example/private"), {
    code: "CODEX_CLI_EXIT_2",
    retryable: false,
    diagnostic: { source: "codex-cli", category: "schema_or_usage", digest: "b".repeat(64), retryable: false, exitCode: 2 }
  });
  await assert.rejects(() => executeWithProviderFallback({
    providerId: "codex-cli",
    stageInput,
    policy: policy({}),
    providerFactory: () => ({ id: "codex-cli", async executeStage() { calls += 1; throw failure; } }),
    delay: async () => undefined,
    circuitStatePath: null
  }), (error: unknown) => error instanceof ProviderExecutionError && /schema or usage.*diagnostic b{12}/iu.test(error.message) && !/Users|private/iu.test(error.message));
  assert.equal(calls, 1);
});

test("outage retries are bounded and preserve deterministic attempt identities before fallback", async () => {
  resetProviderFallbackCircuits();
  const primary = { calls: 0 };
  const result = await executeWithProviderFallback({
    providerId: "primary",
    stageInput,
    policy: policy({ primary: [{ provider: "backup", model: "backup-model", fleetApproved: true, dataPolicy: "private" }] }),
    providerFactory: (id) => id === "primary" ? failure(id, Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), primary) : success(id),
    delay: async () => undefined,
    circuitStatePath: null
  });
  assert.equal(primary.calls, 2);
  assert.equal(result.actualProvider, "backup");
  assert.equal(result.actualModel, "backup-model");
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.attempts.length, 3);
  assert.equal(result.attempts[0]?.attemptId.length, 64);
  assert.equal(new Set(result.attempts.map((attempt) => attempt.attemptId)).size, 3);
});

test('ambiguous native CLI diagnostics never retry, route or open the outage circuit',async()=>{
 for(const category of ['process_exit','schema_or_usage','output_limit']){
  resetProviderFallbackCircuits();const counter={calls:0};let backups=0;
  const error=Object.assign(new Error('private sentinel'),{diagnostic:{source:'codex-cli',category,digest:'d'.repeat(64),stderrExcerpt:'private sentinel'}});
  const execute=()=>executeWithProviderFallback({providerId:'codex-cli',stageInput,policy:policy({'codex-cli':[{provider:'backup',fleetApproved:true,dataPolicy:'approved'}]},{maxRetries:3,circuitFailureThreshold:1}),circuitStatePath:null,providerFactory:id=>{if(id==='codex-cli')return failure(id,error,counter);backups++;return success(id);}});
  for(let i=0;i<2;i++)await assert.rejects(execute,error=>{const result=error as ProviderExecutionError;assert.equal(result.kind,'unverified_output');assert.equal(result.attempts.length,1);assert.doesNotMatch(result.message,/private sentinel/);return true;});
  assert.equal(counter.calls,2);assert.equal(backups,0);
 }
});

test("authentication and configuration failures never retry or route", async () => {
  resetProviderFallbackCircuits();
  let backupCalls = 0;
  await assert.rejects(() => executeWithProviderFallback({
    providerId: "primary", stageInput, policy: policy({ primary: [{ provider: "backup" }] }),
    providerFactory: (id) => id === "primary" ? failure(id, Object.assign(new Error("unauthorized"), { status: 401 })) : { ...success(id), async executeStage(input) { backupCalls += 1; return success(id).executeStage(input); } },
    circuitStatePath: null
  }), (error: unknown) => error instanceof ProviderExecutionError && error.kind === "authentication");
  assert.equal(backupCalls, 0);
});

test("exhausted account quota routes only to an approved provider with a declared data policy", async () => {
  resetProviderFallbackCircuits();
  const quota = Object.assign(new Error("insufficient_quota"), { status: 429, code: "insufficient_quota" });
  await assert.rejects(() => executeWithProviderFallback({ providerId: "openai", stageInput, policy: policy({ openai: [{ provider: "backup" }] }, { allowQuotaFallback: true, maxRetries: 0 }), providerFactory: (id) => id === "openai" ? failure(id, quota) : success(id), circuitStatePath: null }), ProviderExecutionError);
  const result = await executeWithProviderFallback({ providerId: "openai", stageInput, policy: policy({ openai: [{ provider: "backup", fleetApproved: true, dataPolicy: "private" }] }, { allowQuotaFallback: true, maxRetries: 0 }), providerFactory: (id) => id === "openai" ? failure(id, quota) : success(id), circuitStatePath: null });
  assert.equal(result.actualProvider, "backup");
});

test("an open circuit skips the unhealthy provider during cooldown", async () => {
  resetProviderFallbackCircuits();
  const primary = { calls: 0 };
  const config = { providerId: "primary", stageInput, policy: policy({ primary: [{ provider: "backup" }] }, { maxRetries: 0, circuitFailureThreshold: 1 }), providerFactory: (id: string) => id === "primary" ? failure(id, new Error("service unavailable"), primary) : success(id), delay: async () => undefined, circuitStatePath: null };
  await executeWithProviderFallback(config);
  await executeWithProviderFallback(config);
  assert.equal(primary.calls, 1);
});

test("an unclassified failure keeps a redacted detail, retries once and counts toward this host's circuit", async () => {
  resetProviderFallbackCircuits();
  // Synthetic credential-shaped value, assembled so no credential literal is stored.
  const fakeKey = ["sk", "live_" + "A".repeat(8) + "1".repeat(8)].join("-");
  const raw = Object.assign(new Error(`Unexpected end of JSON input at /Users/example/project/out.json for jane@example.com token=abc123 key ${fakeKey}`), { code: "ERR_PARSE" });
  const classified = classifyProviderFailure(raw);
  assert.equal(classified.kind, "unknown");
  assert.equal(classified.transient, true);
  assert.match(classified.message, /^Provider execution failed\. Detail: code ERR_PARSE; Unexpected end of JSON input at \[path\]/u);
  assert.doesNotMatch(classified.message, /Users|example\.com|abc123|live_A/u);
  assert.ok(classified.message.length < 360);

  const primary = { calls: 0 };
  const config = { providerId: "primary", stageInput, policy: policy({}, { maxRetries: 3, circuitFailureThreshold: 2 }),
    providerFactory: (id: string) => failure(id, raw, primary), delay: async () => undefined, circuitStatePath: null };
  await assert.rejects(executeWithProviderFallback(config), (error: unknown) => error instanceof ProviderExecutionError && error.kind === "unknown"
    && error.attempts.length === 2 && /Detail: code ERR_PARSE/u.test(error.attempts[0]?.reason ?? ""));
  assert.equal(primary.calls, 2, "one retry, not maxRetries");
  // Two failures reach the threshold of 2: the next call is skipped during cooldown.
  await assert.rejects(executeWithProviderFallback(config), (error: unknown) => error instanceof ProviderExecutionError && /cooling down/u.test(error.message));
  assert.equal(primary.calls, 2);
});

test("redaction removes credentials, emails, long tokens and host paths", () => {
  const redacted = redactProviderDetail("Authorization: Bearer abc.def ghp_abcdefghijkl password=hunter2 C:\\Users\\x\\a.txt ~/secrets/x " + "f".repeat(40));
  assert.doesNotMatch(redacted, /abc\.def|ghp_|hunter2|Users|secrets|f{40}/u);
  assert.equal(redactProviderDetail("word ".repeat(100)).length, 300);
});

test("oversized stage input fails before any provider call", async () => {
  resetProviderFallbackCircuits();
  const previous = process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS;
  process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS = "10000";
  try {
    const calls = { calls: 0 };
    await assert.rejects(executeWithProviderFallback({ providerId: "primary", stageInput: { ...stageInput, compiledBrief: "x".repeat(20_000) } as StageExecutionInput,
      policy: policy({ primary: [{ provider: "backup" }] }), providerFactory: (id: string) => failure(id, new Error("unused"), calls), delay: async () => undefined, circuitStatePath: null }),
    (error: unknown) => error instanceof ProviderExecutionError && error.kind === "input_too_large" && /over the 10000-character provider input limit/u.test(error.message)
      && error.attempts.length === 1 && error.attempts[0]!.outcome === "skipped");
    assert.equal(calls.calls, 0);
  } finally {
    if (previous === undefined) delete process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS; else process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS = previous;
  }
});


test("typed SDK request timeouts retain bounded outage policy without exposing error bodies", async () => {
  resetProviderFallbackCircuits();
  const timeout = new APIConnectionTimeoutError({ message: "private-response-sentinel token=synthetic-key" });
  const classified = classifyProviderFailure(timeout);
  assert.equal(classified.kind, "provider_outage");
  assert.doesNotMatch(classified.message, /private-response|synthetic-key/);
  assert.notEqual(classifyProviderFailure(new APIUserAbortError()).kind, "provider_outage", "Caller abort is not a provider outage");
  let calls = 0;
  await assert.rejects(executeWithProviderFallback({ providerId: "synthetic", stageInput,
    providerFactory: () => ({ id: "synthetic", async executeStage() { calls += 1; throw timeout; } }),
    policy: policy({}, { maxRetries: 1 }), circuitStatePath: null, delay: async () => undefined
  }), (error: unknown) => error instanceof ProviderExecutionError && error.kind === "provider_outage" && error.attempts.length === 2);
  assert.equal(calls, 2);
  resetProviderFallbackCircuits();
});
