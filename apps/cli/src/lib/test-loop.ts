/** Per-project test → monitor → fix → retest loop: configuration, ledger and
 * decisions. Everything here is pure or touches only the loop's own local
 * files under `.agent-workflow/` of this checkout; the runner that executes
 * cases lives in test-loop-runner.ts.
 *
 * Safety model:
 * - every case runs in a throwaway clone with its remotes removed and a
 *   throwaway database, never in the real checkout or the live database;
 * - the loop ships disabled; `tick` does nothing until `enabled: true`;
 * - spend is capped per run and per day on the estimated model cost;
 * - fixes are tracked as deduplicated items for a human; the loop never
 *   changes a real project. */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

import { classifyBlockLevel, type BlockLevel } from "../../../../packages/storage/src/stuck-items.js";
import { causeSignature } from "../../../../packages/storage/src/stuck-triage.js";

export const DEFAULT_CASES = {
  "answer-question": { workflow: "answer-question", task: "Summarize what this project does, its main entry points and how its tests are run. Answer from the repository only." },
  "review-pr": { workflow: "review-pr", task: "Review the most recent commit for bugs, risks and missing tests. Report findings only; change nothing." },
  "build-feature-small": { workflow: "build-feature", task: "Add one short clarifying comment to the most central function in the project. Keep the change to a single file and run the project's tests." },
  "debug-failure": { workflow: "debug-failure", task: "Run the project's test command, and if anything fails, diagnose the first failure and propose the smallest fix." },
  "docs-only": { workflow: "build-feature", task: "Fix one unclear sentence or typo in README.md. Change documentation only." },
} as const satisfies Record<string, { workflow: string; task: string }>;

const caseSchema = z.object({ workflow: z.string().min(1), task: z.string().min(1).max(2000) });
const stageSchema = z.object({ id: z.string().regex(/^[\w.-]{1,64}$/u), projects: z.array(z.string().min(1)).min(1), cases: z.array(z.string().min(1)).min(1) });

export const testLoopConfigSchema = z.object({
  enabled: z.boolean().default(false),
  cadence_hours: z.number().min(1).max(24 * 30).default(24),
  required_passes: z.number().int().min(1).max(50).default(3),
  timeout_minutes: z.number().min(1).max(180).default(30),
  host_retry_seconds: z.number().min(0).max(3600).default(120),
  spend: z.object({ per_run_usd: z.number().min(0).max(100).default(0.5), per_day_usd: z.number().min(0).max(100).default(1) }).default({ per_run_usd: 0.5, per_day_usd: 1 }),
  provider: z.object({
    billing: z.enum(["subscription", "free-tier", "metered"]).default("metered"),
    env: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/u), z.string()).default({}),
  }).default({ billing: "metered", env: {} }),
  projects: z.record(z.string().regex(/^[\w.-]{1,64}$/u), z.object({ path: z.string().min(1), tasks: z.record(z.string(), z.string().min(1).max(2000)).default({}) })).default({}),
  cases: z.record(z.string().regex(/^[\w.-]{1,64}$/u), caseSchema).default({}),
  stages: z.array(stageSchema).default([]),
}).strict();
export type TestLoopConfig = z.infer<typeof testLoopConfigSchema>;

export function testLoopPaths(rootDir: string) {
  const dir = path.join(rootDir, ".agent-workflow", "test-loop");
  return { config: path.join(rootDir, ".agent-workflow", "test-loop.yaml"), dir, ledger: path.join(dir, "ledger.jsonl"), fixItems: path.join(dir, "fix-items.json"),
    state: path.join(dir, "state.json"), evidence: path.join(dir, "evidence") };
}

/** A missing config file is a disabled loop with no stages. */
export async function loadTestLoopConfig(rootDir: string): Promise<TestLoopConfig> {
  let text: string;
  try { text = await fs.readFile(testLoopPaths(rootDir).config, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return testLoopConfigSchema.parse({}); throw error; }
  const config = testLoopConfigSchema.parse(YAML.parse(text) ?? {});
  validateTestLoopConfig(config);
  return config;
}

export function validateTestLoopConfig(config: TestLoopConfig): void {
  const seen = new Set<string>();
  for (const stage of config.stages) {
    if (seen.has(stage.id)) throw Error(`Duplicate test-loop stage ${stage.id}.`);
    seen.add(stage.id);
    for (const project of stage.projects) if (!config.projects[project]) throw Error(`Stage ${stage.id} names unknown project ${project}.`);
    for (const id of stage.cases) resolveCase(config, id, stage.projects[0]!);
  }
  for (const [id, project] of Object.entries(config.projects)) if (!path.isAbsolute(project.path)) throw Error(`Project ${id} needs an absolute path.`);
}

export function resolveCase(config: TestLoopConfig, caseId: string, projectId: string): { workflow: string; task: string } {
  const base = config.cases[caseId] ?? (DEFAULT_CASES as Record<string, { workflow: string; task: string }>)[caseId];
  if (!base) throw Error(`Unknown test-loop case ${caseId}.`);
  const task = config.projects[projectId]?.tasks[caseId] ?? base.task;
  return { workflow: base.workflow, task };
}

export type CaseOutcome = "passed" | "blocked" | "failed" | "timed-out" | "cost-capped" | "skipped-budget" | "harness-error";

export interface CaseResult {
  id: string;
  stageId: string;
  project: string;
  caseId: string;
  workflow: string;
  startedAt: string;
  finishedAt: string;
  outcome: CaseOutcome;
  runStatus: string | null;
  gate: string | null;
  level: BlockLevel | null;
  reason: string | null;
  stateMs: { total: number; queued: number; running: number };
  stages: Array<{ stageId: string; status: string; queuedMs: number; runningMs: number }>;
  estimatedCostUsd: number;
  billing: TestLoopConfig["provider"]["billing"];
  providers: string[];
  attempt: number;
  retestOf?: string;
  fixItemId?: string;
  evidence?: string;
}

export interface FixItem {
  id: string;
  key: string;
  level: "project" | "item";
  project: string;
  cause: string;
  fix: string;
  status: "open" | "closed" | "resolved";
  openedAt: string;
  closedAt?: string;
  resolvedAt?: string;
  note?: string;
  occurrences: number;
  cases: string[];
}

export async function readLedger(rootDir: string): Promise<CaseResult[]> {
  try {
    return (await fs.readFile(testLoopPaths(rootDir).ledger, "utf8")).split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as CaseResult]; } catch { return []; } });
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export async function appendLedger(rootDir: string, result: CaseResult): Promise<void> {
  const paths = testLoopPaths(rootDir);
  await fs.mkdir(paths.dir, { recursive: true });
  await fs.appendFile(paths.ledger, `${JSON.stringify(result)}\n`);
}

export async function readFixItems(rootDir: string): Promise<FixItem[]> {
  try { return JSON.parse(await fs.readFile(testLoopPaths(rootDir).fixItems, "utf8")) as FixItem[]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export async function writeFixItems(rootDir: string, items: FixItem[]): Promise<void> {
  const paths = testLoopPaths(rootDir);
  await fs.mkdir(paths.dir, { recursive: true });
  const temp = `${paths.fixItems}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(items, null, 2)}\n`);
  await fs.rename(temp, paths.fixItems);
}

const dayKey = (iso: string) => iso.slice(0, 10);

/** Estimated spend recorded today (UTC day of `now`). */
export function spentToday(ledger: readonly CaseResult[], now = new Date()): number {
  const today = dayKey(now.toISOString());
  return ledger.filter(entry => dayKey(entry.startedAt) === today).reduce((total, entry) => total + (entry.estimatedCostUsd || 0), 0);
}

/** The cap for the next run: the per-run cap, bounded by what is left today. Null when nothing useful is left. */
export function nextRunBudget(config: TestLoopConfig, ledger: readonly CaseResult[], now = new Date()): number | null {
  const left = config.spend.per_day_usd - spentToday(ledger, now);
  const budget = Math.min(config.spend.per_run_usd, left);
  return budget >= 0.01 ? Math.round(budget * 10000) / 10000 : null;
}

export const caseKey = (project: string, caseId: string) => `${project}/${caseId}`;

/** Stages whose previous stage passed every case `required_passes` times in a row. */
export function unlockedStages(config: TestLoopConfig, ledger: readonly CaseResult[]): string[] {
  const unlocked: string[] = [];
  for (const [index, stage] of config.stages.entries()) {
    if (index === 0) { unlocked.push(stage.id); continue; }
    const previous = config.stages[index - 1]!;
    const ready = previous.projects.every(project => previous.cases.every(caseId => consecutivePasses(ledger, project, caseId) >= config.required_passes));
    if (!ready) break;
    unlocked.push(stage.id);
  }
  return unlocked;
}

export function consecutivePasses(ledger: readonly CaseResult[], project: string, caseId: string): number {
  let count = 0;
  for (const entry of [...ledger].reverse()) {
    if (entry.project !== project || entry.caseId !== caseId || entry.outcome === "skipped-budget") continue;
    if (entry.outcome !== "passed") break;
    count += 1;
  }
  return count;
}

/** True when the schedule should run now: enabled and the cadence has elapsed since the last scheduled pass. */
export function scheduleDue(config: TestLoopConfig, lastPassAt: string | null, now = new Date()): boolean {
  if (!config.enabled) return false;
  if (!lastPassAt) return true;
  return now.getTime() - Date.parse(lastPassAt) >= config.cadence_hours * 3_600_000;
}

const short = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

/** Turn a failing result into at most one deduplicated fix item. Host-level
 * problems get none (the loop waits and retries); project-level problems get
 * one "fix this project" item per project and cause; code bugs get one item
 * per project, case and cause. Returns the item id, if any. */
export function recordFixItem(items: FixItem[], result: CaseResult, projectPath: string, now = new Date()): string | undefined {
  if (result.outcome === "passed" || result.outcome === "skipped-budget" || result.outcome === "cost-capped" || !result.level || result.level === "host") return undefined;
  if (result.outcome === "harness-error") return undefined;
  const cause = causeSignature(result.reason ?? result.gate ?? "unknown");
  const key = result.level === "project" ? `project:${result.project}:${cause}` : `item:${result.project}:${result.caseId}:${cause}`;
  const existing = items.find(item => item.key === key && item.status !== "resolved");
  const ck = caseKey(result.project, result.caseId);
  if (existing) {
    existing.occurrences += 1;
    if (!existing.cases.includes(ck)) existing.cases.push(ck);
    return existing.id;
  }
  const said = cause.replace(/\.+$/u, "");
  const fix = result.gate === "approval-required"
    ? `Fix this project's approval policy: ${said}. Nobody can approve inside a test-loop case. If the action is safe to run unattended, set \`actions.auto_approve_max_risk\` (for example \`low\` for read-only and test commands) or add an \`actions.approval_rules\` entry for it in the real project's .agent-workflow/project.yaml; then close this item with \`npm run agentflow -- test-loop fix close <id>\`.`
    : result.level === "project"
    ? `Fix this project: ${said}. Run \`npm run agentflow -- project upgrade --project ${JSON.stringify(projectPath)}\` to list setup gaps, fix the named one in the real project, then close this item with \`npm run agentflow -- test-loop fix close <id>\`.`
    : `Code or task problem in ${ck}: ${said}. Inspect the case evidence, fix it in the real project by hand if it is a real bug, then close this item with \`npm run agentflow -- test-loop fix close <id>\`.`;
  const id = `fix-${short({ key, at: now.toISOString(), nonce: randomUUID() })}`;
  items.push({ id, key, level: result.level, project: result.project, cause, fix: fix.replace("<id>", id), status: "open", openedAt: now.toISOString(), occurrences: 1, cases: [ck] });
  return id;
}

/** Cases to rerun: those linked to a closed (not yet resolved) fix item. */
export function retestCandidates(items: readonly FixItem[]): Array<{ fixItemId: string; project: string; caseId: string }> {
  return items.filter(item => item.status === "closed").flatMap(item => item.cases.map(ck => {
    const [project, caseId] = ck.split("/") as [string, string];
    return { fixItemId: item.id, project, caseId };
  }));
}

/** Apply a retest result: a pass resolves the item once all its cases pass; a failure reopens it. */
export function applyRetest(items: FixItem[], fixItemId: string, results: readonly CaseResult[], now = new Date()): FixItem["status"] | undefined {
  const item = items.find(entry => entry.id === fixItemId);
  if (!item) return undefined;
  if (results.every(result => result.outcome === "passed")) { item.status = "resolved"; item.resolvedAt = now.toISOString(); }
  else if (results.some(result => !["skipped-budget", "cost-capped", "harness-error"].includes(result.outcome))) { item.status = "open"; delete item.closedAt; }
  return item.status;
}

/** Outcome and gate from a finished run's evidence. */
export function classifyCase(input: { runStatus: string | null; timedOut: boolean; costCapped: boolean; harnessError?: string; blockReason: string | null; markers: string[]; pendingApprovals: number }): Pick<CaseResult, "outcome" | "gate" | "level" | "reason"> {
  if (input.harnessError) return { outcome: "harness-error", gate: "harness", level: null, reason: input.harnessError.slice(0, 500) };
  if (input.costCapped) return { outcome: "cost-capped", gate: "spend-cap", level: null, reason: "Stopped at the per-run spend cap." };
  if (input.runStatus === "completed") return { outcome: "passed", gate: null, level: null, reason: null };
  // Nobody can approve inside a throwaway case, so a held approval is a project
  // policy gap: the project's config does not let that action run unattended.
  if (input.pendingApprovals > 0) return { outcome: "blocked", gate: "approval-required", level: "project", reason: input.blockReason ?? `${input.pendingApprovals} approval(s) pending.` };
  if (input.timedOut) return { outcome: "timed-out", gate: "timeout", level: classifyBlockLevel(input.blockReason, input.markers), reason: input.blockReason ?? "The case did not finish within its timeout." };
  const reason = input.blockReason ?? `Run ended ${input.runStatus ?? "without a status"}.`;
  return { outcome: input.runStatus === "blocked" ? "blocked" : "failed", gate: gateName(reason), level: classifyBlockLevel(reason, input.markers), reason: reason.slice(0, 500) };
}

/** A short, stable name for the gate that stopped a case. */
export function gateName(reason: string): string {
  const rules: Array<[RegExp, string]> = [
    [/docker|environment readiness|image build/iu, "environment"], [/provider|rate limit|circuit/iu, "provider"],
    [/approval/iu, "approval"], [/not allowed by project policy|blocked pattern|metacharacter/iu, "command-policy"],
    [/allowed_write_paths|write.*not allowed|outside the project/iu, "write-policy"], [/verification|test(?:s)? failed|exit code/iu, "verification"],
    [/admission|setup gap|repair commits|environment profile/iu, "project-setup"], [/patch|hunk|base.?match/iu, "patch"],
    [/source drift|stale source|scope/iu, "source-scope"], [/evidence|read budget/iu, "evidence"],
  ];
  return rules.find(([pattern]) => pattern.test(reason))?.[1] ?? "other";
}

export interface ThroughputSummary {
  windowDays: number;
  runs: number;
  passed: number;
  completionRate: number | null;
  avgMs: { total: number; queued: number; running: number } | null;
  topBlockers: Array<{ gate: string; count: number }>;
  spendTodayUsd: number;
  spendWindowUsd: number;
  perDayCapUsd: number;
  openFixItems: number;
  byCase: Array<{ key: string; last: CaseOutcome; consecutivePasses: number; lastAt: string }>;
}

export function summarizeThroughput(config: TestLoopConfig, ledger: readonly CaseResult[], items: readonly FixItem[], now = new Date(), windowDays = 7): ThroughputSummary {
  const since = now.getTime() - windowDays * 86_400_000;
  const window = ledger.filter(entry => Date.parse(entry.startedAt) >= since && entry.outcome !== "skipped-budget");
  const passed = window.filter(entry => entry.outcome === "passed").length;
  const avg = (pick: (entry: CaseResult) => number) => Math.round(window.reduce((total, entry) => total + pick(entry), 0) / window.length);
  const blockers = new Map<string, number>();
  for (const entry of window) if (entry.gate) blockers.set(entry.gate, (blockers.get(entry.gate) ?? 0) + 1);
  const latest = new Map<string, CaseResult>();
  for (const entry of ledger) if (entry.outcome !== "skipped-budget") latest.set(caseKey(entry.project, entry.caseId), entry);
  return {
    windowDays, runs: window.length, passed, completionRate: window.length ? passed / window.length : null,
    avgMs: window.length ? { total: avg(entry => entry.stateMs.total), queued: avg(entry => entry.stateMs.queued), running: avg(entry => entry.stateMs.running) } : null,
    topBlockers: [...blockers].map(([gate, count]) => ({ gate, count })).sort((a, b) => b.count - a.count || a.gate.localeCompare(b.gate)).slice(0, 5),
    spendTodayUsd: spentToday(ledger, now), spendWindowUsd: window.reduce((total, entry) => total + (entry.estimatedCostUsd || 0), 0), perDayCapUsd: config.spend.per_day_usd,
    openFixItems: items.filter(item => item.status === "open").length,
    byCase: [...latest].map(([key, entry]) => ({ key, last: entry.outcome, consecutivePasses: consecutivePasses(ledger, entry.project, entry.caseId), lastAt: entry.startedAt })).sort((a, b) => a.key.localeCompare(b.key)),
  };
}
