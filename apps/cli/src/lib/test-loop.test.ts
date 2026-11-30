import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { renderTestLoopHtml } from "../dashboard/test-loop.js";
import { applyRetest, classifyCase, loadTestLoopConfig, nextRunBudget, readFixItems, readLedger, recordFixItem, retestCandidates, scheduleDue, summarizeThroughput,
  testLoopConfigSchema, unlockedStages, writeFixItems, type CaseResult, type TestLoopConfig } from "./test-loop.js";
import { runTestLoopRetests, runTestLoopStage, runTestLoopTick, type CaseExecutor } from "./test-loop-orchestrator.js";
import { caseEnvironment, defaultRunnerDeps, isolatedClone, LOOP_DATABASE } from "./test-loop-runner.js";

const run = promisify(execFile);
const config = (extra: Partial<TestLoopConfig> = {}): TestLoopConfig => testLoopConfigSchema.parse({
  projects: { alpha: { path: "/synthetic/alpha" }, beta: { path: "/synthetic/beta" } },
  stages: [{ id: "s1", projects: ["alpha"], cases: ["answer-question", "review-pr"] }, { id: "s2", projects: ["alpha", "beta"], cases: ["debug-failure"] }],
  required_passes: 2, host_retry_seconds: 0, ...extra });
const result = (overrides: Partial<CaseResult>): CaseResult => ({ id: `case-${Math.random()}`, stageId: "s1", project: "alpha", caseId: "answer-question", workflow: "answer-question",
  startedAt: "2026-01-02T10:00:00.000Z", finishedAt: "2026-01-02T10:05:00.000Z", outcome: "passed", runStatus: "completed", gate: null, level: null, reason: null,
  stateMs: { total: 300_000, queued: 1000, running: 299_000 }, stages: [], estimatedCostUsd: 0.1, billing: "subscription", providers: ["codex-cli"], attempt: 1, ...overrides });

test("the loop ships disabled with a $1/day cap, and a missing config file is a disabled loop", async () => {
  const defaults = testLoopConfigSchema.parse({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.spend.per_day_usd, 1);
  assert.equal(defaults.cadence_hours, 24);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "loop-config-"));
  assert.equal((await loadTestLoopConfig(root)).enabled, false);
  assert.equal(scheduleDue(defaults, null), false, "a disabled loop is never due");
  assert.equal(scheduleDue({ ...defaults, enabled: true }, "2026-01-01T00:00:00Z", new Date("2026-01-01T12:00:00Z")), false);
  assert.equal(scheduleDue({ ...defaults, enabled: true }, "2026-01-01T00:00:00Z", new Date("2026-01-02T00:00:00Z")), true);
  await fs.rm(root, { recursive: true, force: true });
});

test("a later stage unlocks only after every case of the previous stage passed N times in a row", () => {
  const cfg = config();
  assert.deepEqual(unlockedStages(cfg, []), ["s1"]);
  const once = [result({ caseId: "answer-question" }), result({ caseId: "review-pr" })];
  assert.deepEqual(unlockedStages(cfg, once), ["s1"]);
  assert.deepEqual(unlockedStages(cfg, [...once, ...once]), ["s1", "s2"]);
  assert.deepEqual(unlockedStages(cfg, [...once, ...once, result({ caseId: "review-pr", outcome: "failed" })]), ["s1"], "a failure resets the streak");
});

test("spend is capped per run and by what is left today", () => {
  const cfg = config({ spend: { per_run_usd: 0.5, per_day_usd: 1 } });
  const now = new Date("2026-01-02T12:00:00Z");
  assert.equal(nextRunBudget(cfg, [], now), 0.5);
  assert.equal(nextRunBudget(cfg, [result({ estimatedCostUsd: 0.8 })], now), 0.2);
  assert.equal(nextRunBudget(cfg, [result({ estimatedCostUsd: 1 })], now), null);
  assert.equal(nextRunBudget(cfg, [result({ estimatedCostUsd: 1, startedAt: "2026-01-01T10:00:00Z" })], now), 0.5, "yesterday's spend does not count");
});

test("fix items: none for host problems, one per project cause, one per case cause, and retest resolves or reopens", () => {
  const items: Parameters<typeof recordFixItem>[0] = [];
  assert.equal(recordFixItem(items, result({ outcome: "blocked", level: "host", reason: "failed to connect to the docker API" }), "/synthetic/alpha"), undefined);
  const project = recordFixItem(items, result({ outcome: "blocked", level: "project", reason: "Repair commits are not enabled for run 1" }), "/synthetic/alpha");
  const again = recordFixItem(items, result({ caseId: "review-pr", outcome: "blocked", level: "project", reason: "Repair commits are not enabled for run 2" }), "/synthetic/alpha");
  assert.equal(project, again, "same project cause is deduplicated");
  assert.equal(items.length, 1);
  assert.deepEqual(items[0]!.cases, ["alpha/answer-question", "alpha/review-pr"]);
  assert.match(items[0]!.fix, /project upgrade --project/u);
  assert.doesNotMatch(items[0]!.fix, /\.\./u, "a cause's own full stop is not doubled");
  const policy = recordFixItem([], result({ outcome: "blocked", gate: "approval-required", level: "project", reason: "Approval required for local_command: git show --stat HEAD" }), "/synthetic/alpha");
  assert.ok(policy);
  const approvalItems: Parameters<typeof recordFixItem>[0] = [];
  recordFixItem(approvalItems, result({ outcome: "blocked", gate: "approval-required", level: "project", reason: "Approval required for local_command: git show --stat HEAD" }), "/synthetic/alpha");
  assert.match(approvalItems[0]!.fix, /approval policy: .*git show.*auto_approve_max_risk.*approval_rules/u);
  const code = recordFixItem(items, result({ outcome: "failed", level: "item", reason: "Verification command failed: npm test (exit code 1)" }), "/synthetic/alpha");
  assert.notEqual(code, project);
  assert.equal(items.length, 2);
  assert.deepEqual(retestCandidates(items), [], "open items are not retested");
  items[0]!.status = "closed";
  assert.deepEqual(retestCandidates(items).map(entry => entry.caseId), ["answer-question", "review-pr"]);
  assert.equal(applyRetest(items, project!, [result({ outcome: "passed" }), result({ outcome: "failed", level: "item", reason: "x" })]), "open");
  items[0]!.status = "closed";
  assert.equal(applyRetest(items, project!, [result({}), result({ caseId: "review-pr" })]), "resolved");
});

test("cases are classified by the gate that stopped them", () => {
  assert.equal(classifyCase({ runStatus: "completed", timedOut: false, costCapped: false, blockReason: null, markers: [], pendingApprovals: 0 }).outcome, "passed");
  assert.deepEqual(classifyCase({ runStatus: "blocked", timedOut: false, costCapped: false, blockReason: "failed to connect to the docker API", markers: [], pendingApprovals: 0 }),
    { outcome: "blocked", gate: "environment", level: "host", reason: "failed to connect to the docker API" });
  assert.equal(classifyCase({ runStatus: "running", timedOut: false, costCapped: true, blockReason: null, markers: [], pendingApprovals: 0 }).gate, "spend-cap");
  assert.equal(classifyCase({ runStatus: "blocked", timedOut: false, costCapped: false, blockReason: null, markers: [], pendingApprovals: 2 }).gate, "approval-required");
  const held = classifyCase({ runStatus: "running", timedOut: false, costCapped: false, blockReason: "Approval required for local_command: git show --stat HEAD", markers: [], pendingApprovals: 1 });
  assert.deepEqual(held, { outcome: "blocked", gate: "approval-required", level: "project", reason: "Approval required for local_command: git show --stat HEAD" });
  assert.equal(classifyCase({ runStatus: null, timedOut: false, costCapped: false, harnessError: "clone failed", blockReason: null, markers: [], pendingApprovals: 0 }).outcome, "harness-error");
});

test("the case environment turns off paid fallback, approval autopilot and Partner, and keeps circuits private", () => {
  const env = caseEnvironment({ AGENTFLOW_FALLBACK_PROVIDER: "metered", AGENTFLOW_APPROVAL_AUTOPILOT: "on", TEST_DATABASE_URL: "postgres://x/y", PATH: "/bin" },
    config({ provider: { billing: "subscription", env: { DEFAULT_MODEL_PROVIDER: "codex-cli" } } }), "postgres://host/agentflow_loop_0", "/tmp/case");
  assert.equal(env.AGENTFLOW_FALLBACK_PROVIDER, "");
  assert.equal(env.AGENTFLOW_APPROVAL_AUTOPILOT, "off");
  assert.equal(env.AGENTFLOW_QUEUE_PARTNER, "0");
  assert.equal(env.DATABASE_URL, "postgres://host/agentflow_loop_0");
  assert.equal(env.TEST_DATABASE_URL, undefined);
  assert.equal(env.AGENTFLOW_PROVIDER_CIRCUIT_STATE, path.join("/tmp/case", "provider-circuits.json"));
  assert.equal(env.DEFAULT_MODEL_PROVIDER, "codex-cli");
  assert.match("agentflow_loop_0123456789abcdef0123456789abcdef", LOOP_DATABASE);
  assert.doesNotMatch("agentflow", LOOP_DATABASE);
});

test("the throwaway clone has no remotes and cannot push, and the real checkout is untouched", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "loop-clone-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const origin = path.join(base, "origin.git"), source = path.join(base, "source"), work = path.join(base, "work");
  await run("git", ["init", "--quiet", "--bare", origin]);
  await run("git", ["init", "--quiet", source]);
  await fs.writeFile(path.join(source, "README.md"), "synthetic\n");
  await run("git", ["-C", source, "add", "README.md"]);
  await run("git", ["-C", source, "-c", `user.email=${["loop", "example.invalid"].join("@")}`, "-c", "user.name=Loop", "commit", "--quiet", "-m", "init"]);
  await run("git", ["-C", source, "remote", "add", "origin", origin]);
  await fs.writeFile(path.join(source, "uncommitted.txt"), "local only\n");
  await fs.mkdir(work);
  const clone = await isolatedClone(defaultRunnerDeps, source, work);
  assert.equal((await run("git", ["-C", clone, "remote"])).stdout.trim(), "");
  await assert.rejects(run("git", ["-C", clone, "push", origin, "HEAD:refs/heads/leak"]), "a push to an explicit URL is rewritten to an invalid one");
  assert.equal((await run("git", ["--git-dir", origin, "for-each-ref"])).stdout.trim(), "", "nothing reached the remote");
  await assert.rejects(fs.access(path.join(clone, "uncommitted.txt")), "only committed HEAD is cloned");
  assert.equal((await run("git", ["-C", source, "remote"])).stdout.trim(), "origin", "the real checkout keeps its remote");
  assert.equal(await fs.readFile(path.join(source, "uncommitted.txt"), "utf8"), "local only\n");
});

test("stages run one case at a time, retry host problems once, stop at the daily cap, and retest closed fix items", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "loop-run-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, ".agent-workflow"), { recursive: true });
  await fs.writeFile(path.join(root, ".agent-workflow", "test-loop.yaml"), [
    "host_retry_seconds: 0", "required_passes: 1", "spend: { per_run_usd: 0.5, per_day_usd: 1 }",
    "projects: { alpha: { path: /synthetic/alpha } }", "stages:", "  - { id: s1, projects: [alpha], cases: [answer-question, review-pr] }",
    "  - { id: s2, projects: [alpha], cases: [docs-only] }", ""].join("\n"));
  const now = () => new Date();
  let active = 0, maxActive = 0;
  const calls: string[] = [];
  const outcomes: Record<string, Array<Partial<CaseResult>>> = {
    "answer-question": [{ outcome: "blocked", level: "host", gate: "environment", reason: "failed to connect to the docker API" }, { outcome: "passed" }],
    "review-pr": [{ outcome: "failed", level: "project", gate: "project-setup", reason: "Repair commits are not enabled" }, { outcome: "passed" }],
  };
  const execute: CaseExecutor = async (_root, _config, request) => {
    active += 1; maxActive = Math.max(maxActive, active);
    calls.push(`${request.caseId}#${request.attempt}`);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    const next = outcomes[request.caseId]!.shift() ?? { outcome: "passed" };
    return result({ stageId: request.stageId, caseId: request.caseId, startedAt: now().toISOString(), estimatedCostUsd: 0.2, attempt: request.attempt ?? 1, ...next });
  };
  await assert.rejects(runTestLoopStage(root, "s2", { execute }), /locked/u);
  const results = await runTestLoopStage(root, "s1", { execute });
  assert.equal(maxActive, 1, "concurrency 1");
  assert.deepEqual(calls, ["answer-question#1", "answer-question#2", "review-pr#1"], "the host failure was retried once");
  assert.deepEqual(results.map(entry => entry.outcome), ["passed", "failed"]);
  const items = await readFixItems(root);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.level, "project");
  assert.equal((await readLedger(root)).length, 3, "the host attempt is recorded too");
  assert.deepEqual((await runTestLoopTick(root, { execute })).ran, false, "the schedule is disabled");

  items[0]!.status = "closed";
  await writeFixItems(root, items);
  const retests = await runTestLoopRetests(root, { execute });
  assert.deepEqual(retests, [{ fixItemId: items[0]!.id, status: "resolved" }]);
  // 0.2 × 5 = 1.0: today's cap is used up, so the next case is skipped, not run.
  await runTestLoopStage(root, "s1", { execute });
  const ledger = await readLedger(root);
  assert.equal(ledger.at(-1)!.outcome, "skipped-budget");
  assert.ok(ledger.filter(entry => entry.outcome !== "skipped-budget").reduce((total, entry) => total + entry.estimatedCostUsd, 0) <= 1.0001);
});

test("the throughput panel shows completion rate, time in state, top blockers and spend, read-only", () => {
  const cfg = config();
  const ledger = [result({ startedAt: new Date().toISOString() }), result({ startedAt: new Date().toISOString(), outcome: "blocked", gate: "environment", level: "host", reason: "<docker>" })];
  const summary = summarizeThroughput(cfg, ledger, []);
  assert.equal(summary.completionRate, 0.5);
  assert.deepEqual(summary.topBlockers, [{ gate: "environment", count: 1 }]);
  const html = renderTestLoopHtml({ enabled: false, cadenceHours: 24, stages: [{ id: "s1", unlocked: true }], summary, recent: ledger, fixItems: [] });
  assert.match(html, /50%/u);
  assert.match(html, /Schedule: disabled/u);
  assert.match(html, /&lt;docker&gt;/u);
  assert.doesNotMatch(html, /<form|<button|method="post"/iu);
});
