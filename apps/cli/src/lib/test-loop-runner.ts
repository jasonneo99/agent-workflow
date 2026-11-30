/** Executes one test-loop case in isolation.
 *
 * Each case gets:
 * - a throwaway clone of the project's committed HEAD (never the real
 *   checkout), with every remote removed and pushes rewritten to an invalid
 *   URL, so nothing can be pushed even by mistake;
 * - a throwaway database (`agentflow_loop_<uuid>`) created from the same
 *   server, migrated and seeded, then dropped; only that exact name is ever
 *   dropped;
 * - a CLI subprocess (`run-and-watch`, concurrency 1) whose provider
 *   fallback, approval autopilot and Queue Partner are off and whose provider
 *   circuit state is private to the case;
 * - a spend watchdog that stops the case when its estimated model cost
 *   passes the per-run cap. */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";

import { databaseUrl } from "../../../../packages/storage/src/client.js";
import { classifyCase, resolveCase, type CaseResult, type TestLoopConfig } from "./test-loop.js";

export interface CaseRequest { stageId: string; project: string; caseId: string; budgetUsd: number; attempt?: number; retestOf?: string }

interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

export interface RunnerDeps {
  exec(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; onSpawn?: (child: ChildProcess) => void }): Promise<ExecResult>;
  now(): Date;
}

export const defaultRunnerDeps: RunnerDeps = {
  exec: (command, args, options) => new Promise(resolve => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    child.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-200_000); });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-200_000); });
    const timer = setTimeout(() => { timedOut = true; stop(child); }, options.timeoutMs);
    options.onSpawn?.(child);
    child.once("error", error => { clearTimeout(timer); resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut }); });
    child.once("exit", code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  }),
  now: () => new Date(),
};

function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 10_000).unref();
}

export const LOOP_DATABASE = /^agentflow_loop_[a-f0-9]{32}$/u;

/** Environment for the case's CLI subprocess. Paid fallback, approval
 * autopilot and Queue Partner are off; the provider settings come from the
 * loop config. */
export function caseEnvironment(base: NodeJS.ProcessEnv, config: TestLoopConfig, databaseUrlValue: string, workDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...config.provider.env };
  delete env.TEST_DATABASE_URL;
  return { ...env, DATABASE_URL: databaseUrlValue, AGENTFLOW_FALLBACK_PROVIDER: "", AGENTFLOW_PROVIDER_FALLBACK_POLICY: "", AGENTFLOW_APPROVAL_AUTOPILOT: "off",
    AGENTFLOW_QUEUE_PARTNER: "0", AGENTFLOW_PROVIDER_CIRCUIT_STATE: path.join(workDir, "provider-circuits.json"), AGENTFLOW_TEST_LOOP: "1",
    GIT_TERMINAL_PROMPT: "0" };
}

/** Clone committed HEAD into workDir with no way to push. Returns the clone path. */
export async function isolatedClone(deps: RunnerDeps, source: string, workDir: string): Promise<string> {
  const realSource = await fs.realpath(source);
  const clone = path.join(workDir, "project");
  if (clone.startsWith(`${realSource}${path.sep}`) || clone === realSource) throw Error("The throwaway clone must be outside the real project.");
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: string[], cwd: string) => {
    const result = await deps.exec("git", args, { cwd, env, timeoutMs: 120_000 });
    if (result.code !== 0) throw Error(`git ${args[0]} failed: ${result.stderr.trim().slice(0, 300)}`);
    return result.stdout;
  };
  await git(["clone", "--quiet", "--no-hardlinks", "--local", "--single-branch", realSource, clone], workDir);
  for (const remote of (await git(["remote"], clone)).split("\n").map(line => line.trim()).filter(Boolean)) await git(["remote", "remove", remote], clone);
  await git(["config", "--local", "url.invalid://test-loop-push-blocked/.pushInsteadOf", ""], clone);
  await git(["config", "--local", "core.hooksPath", "/dev/null"], clone);
  if ((await git(["remote"], clone)).trim()) throw Error("The throwaway clone still has a remote.");
  return clone;
}

async function adminClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000 });
  await client.connect();
  return client;
}

/** Run one case end to end and return its ledger entry. Never throws for case failures. */
export async function runTestLoopCase(rootDir: string, config: TestLoopConfig, request: CaseRequest, deps: RunnerDeps = defaultRunnerDeps): Promise<CaseResult> {
  const project = config.projects[request.project];
  const { workflow, task } = resolveCase(config, request.caseId, request.project);
  const startedAt = deps.now();
  const id = `case-${startedAt.toISOString().replace(/[-:.TZ]/gu, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const base: CaseResult = { id, stageId: request.stageId, project: request.project, caseId: request.caseId, workflow, startedAt: startedAt.toISOString(), finishedAt: startedAt.toISOString(),
    outcome: "harness-error", runStatus: null, gate: "harness", level: null, reason: null, stateMs: { total: 0, queued: 0, running: 0 }, stages: [], estimatedCostUsd: 0,
    billing: config.provider.billing, providers: [], attempt: request.attempt ?? 1, ...(request.retestOf ? { retestOf: request.retestOf } : {}) };
  if (!project) return { ...base, reason: `Unknown project ${request.project}.` };
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-test-loop-"));
  const name = `agentflow_loop_${randomUUID().replaceAll("-", "")}`;
  if (!LOOP_DATABASE.test(name)) throw Error("Unexpected throwaway database name.");
  const target = new URL(databaseUrl());
  if (target.pathname === `/${name}`) throw Error("Refusing to reuse the configured database.");
  target.pathname = `/${name}`;
  let admin: pg.Client | undefined, created = false, costCapped = false, timedOut = false, harnessError: string | undefined;
  let fixture: pg.Client | undefined, watchdog: NodeJS.Timeout | undefined;
  try {
    const clone = await isolatedClone(deps, project.path, workDir);
    admin = await adminClient();
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    fixture = new pg.Client({ connectionString: target.href, connectionTimeoutMillis: 5000 });
    await fixture.connect();
    await fixture.query(await fs.readFile(path.join(rootDir, "infra", "init.sql"), "utf8"));
    const env = caseEnvironment(process.env, config, target.href, workDir);
    const cli = (args: string[], timeoutMs: number, onSpawn?: (child: ChildProcess) => void) =>
      deps.exec(process.execPath, [path.join(rootDir, "scripts", "agentflow.mjs"), ...args], { cwd: rootDir, env, timeoutMs, onSpawn });
    for (const step of [["migrate-storage"], ["bootstrap-storage"]]) {
      const done = await cli(step, 300_000);
      if (done.code !== 0) throw Error(`${step[0]} failed in the throwaway database: ${(done.stderr || done.stdout).trim().slice(-300)}`);
    }
    const timeoutMs = config.timeout_minutes * 60_000;
    const run = await cli(["run-and-watch", workflow, "--project", clone, "--task", task, "--worker-concurrency", "1", "--timeout-ms", String(timeoutMs),
      "--out", path.join(workDir, "exports")], timeoutMs + 120_000, child => {
      watchdog = setInterval(() => { void (async () => {
        try {
          if ((await caseCost(fixture!)).total > request.budgetUsd) { costCapped = true; stop(child); return; }
          // Nobody can approve inside the case; stop instead of waiting out the timeout.
          if (await pendingApprovalCount(fixture!) > 0) stop(child);
        } catch { /* The next poll retries. */ }
      })(); }, 5000);
    });
    timedOut = run.timedOut || /timed out|timeout/iu.test(run.stderr.slice(-2000)) && run.code !== 0;
    const evidence = await collectEvidence(fixture);
    const cost = await caseCost(fixture);
    const outcome = classifyCase({ runStatus: evidence.runStatus, timedOut, costCapped, blockReason: evidence.blockReason, markers: evidence.markers, pendingApprovals: evidence.pendingApprovals,
      ...(evidence.runStatus === null ? { harnessError: `No run was created: ${(run.stderr || run.stdout).trim().slice(-400)}` } : {}) });
    const evidenceDir = path.join(rootDir, ".agent-workflow", "test-loop", "evidence", id);
    await fs.mkdir(evidenceDir, { recursive: true });
    await fs.writeFile(path.join(evidenceDir, "cli.log"), `${run.stdout.slice(-60_000)}\n--- stderr ---\n${run.stderr.slice(-60_000)}`);
    await fs.cp(path.join(workDir, "exports"), path.join(evidenceDir, "exports"), { recursive: true }).catch(() => undefined);
    return { ...base, ...outcome, runStatus: evidence.runStatus, stateMs: evidence.stateMs, stages: evidence.stages, estimatedCostUsd: cost.total, providers: cost.providers,
      finishedAt: deps.now().toISOString(), evidence: path.relative(rootDir, evidenceDir) };
  } catch (error) {
    harnessError = error instanceof Error ? error.message : String(error);
    const cost = fixture ? await caseCost(fixture).catch(() => ({ total: 0, providers: [] })) : { total: 0, providers: [] };
    return { ...base, ...classifyCase({ runStatus: null, timedOut, costCapped, harnessError, blockReason: null, markers: [], pendingApprovals: 0 }),
      estimatedCostUsd: cost.total, providers: cost.providers, finishedAt: deps.now().toISOString() };
  } finally {
    if (watchdog) clearInterval(watchdog);
    await fixture?.end().catch(() => undefined);
    if (created && admin && LOOP_DATABASE.test(name)) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    await admin?.end().catch(() => undefined);
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function pendingApprovalCount(client: Pick<pg.ClientBase, "query">): Promise<number> {
  return Number((await client.query<{ n: string }>("select count(*)::text n from action_approvals where status='pending'")).rows[0]?.n ?? 0);
}

export async function caseCost(client: Pick<pg.ClientBase, "query">): Promise<{ total: number; providers: string[] }> {
  const row = (await client.query<{ total: string | null; providers: string[] | null }>(
    `select coalesce(sum((content->'usage'->>'costUsd')::numeric),0)::text total,
       array_remove(array_agg(distinct content->>'actualProviderId'), null) providers
     from artifacts where kind='model_route'`)).rows[0];
  return { total: Math.round(Number(row?.total ?? 0) * 10000) / 10000, providers: row?.providers ?? [] };
}

export async function collectEvidence(client: Pick<pg.ClientBase, "query">): Promise<{ runStatus: string | null; blockReason: string | null; markers: string[]; pendingApprovals: number;
  stateMs: CaseResult["stateMs"]; stages: CaseResult["stages"] }> {
  const run = (await client.query<{ id: string; status: string; total_ms: string }>(
    "select id::text, status, (extract(epoch from (coalesce(finished_at, now()) - started_at))*1000)::bigint::text total_ms from workflow_runs order by started_at limit 1")).rows[0];
  if (!run) return { runStatus: null, blockReason: null, markers: [], pendingApprovals: 0, stateMs: { total: 0, queued: 0, running: 0 }, stages: [] };
  const stages = (await client.query<{ stage_id: string; status: string; queued_ms: string; running_ms: string }>(
    `select stage_id, status,
       coalesce((extract(epoch from (started_at - available_at))*1000)::bigint, 0)::text queued_ms,
       coalesce((extract(epoch from (coalesce(finished_at, now()) - started_at))*1000)::bigint, 0)::text running_ms
     from workflow_tasks where run_id=$1 order by started_at nulls last, stage_id`, [run.id])).rows
    .map(row => ({ stageId: row.stage_id, status: row.status, queuedMs: Math.max(0, Number(row.queued_ms)), runningMs: Math.max(0, Number(row.running_ms)) }));
  const reason = (await client.query<{ reason: string | null }>(
    `select coalesce(nullif(metadata->>'failureReason',''), nullif(metadata->>'reason',''), summary) reason from action_receipts
     where run_id=$1 and action_type in ('stage_blocked','stage_failed') order by created_at desc, id desc limit 1`, [run.id])).rows[0]?.reason ?? null;
  const markers = (await client.query<{ action_type: string }>(
    `select distinct action_type from action_receipts where run_id=$1 and action_type in ('stage_waiting_on_host','host_readiness_alert','preexisting_test_failures','project_test_suite_repair_needed')`, [run.id])).rows.map(row => row.action_type);
  const pending = (await client.query<{ action_type: string; target: string }>(
    "select action_type, target from action_approvals where run_id=$1 and status='pending' order by created_at, id", [run.id])).rows;
  const approvalReason = pending.length ? `Approval required for ${pending.slice(0, 3).map(row => `${row.action_type}: ${row.target.slice(0, 160)}`).join("; ")}${pending.length > 3 ? ` (+${pending.length - 3} more)` : ""}` : null;
  return { runStatus: run.status, blockReason: reason ?? approvalReason, markers, pendingApprovals: pending.length,
    stateMs: { total: Number(run.total_ms), queued: stages.reduce((total, stage) => total + stage.queuedMs, 0), running: stages.reduce((total, stage) => total + stage.runningMs, 0) }, stages };
}
