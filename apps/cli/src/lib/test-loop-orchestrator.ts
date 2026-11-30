/** Runs test-loop stages, retests and scheduled ticks, strictly one case at a time. */

import fs from "node:fs/promises";

import { appendLedger, applyRetest, caseKey, loadTestLoopConfig, nextRunBudget, readFixItems, readLedger, recordFixItem, retestCandidates, scheduleDue,
  testLoopPaths, unlockedStages, writeFixItems, type CaseResult, type TestLoopConfig } from "./test-loop.js";
import { runTestLoopCase, type CaseRequest } from "./test-loop-runner.js";

export type CaseExecutor = (rootDir: string, config: TestLoopConfig, request: CaseRequest) => Promise<CaseResult>;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Run one case, retrying a host-level failure once, and record it. */
async function runAndRecord(rootDir: string, config: TestLoopConfig, request: Omit<CaseRequest, "budgetUsd">, execute: CaseExecutor, now: () => Date, log: (line: string) => void): Promise<CaseResult> {
  let attempt = 1;
  for (;;) {
    const ledger = await readLedger(rootDir);
    const budget = nextRunBudget(config, ledger, now());
    if (budget === null) {
      const at = now().toISOString();
      const skipped: CaseResult = { id: `skip-${at}`, stageId: request.stageId, project: request.project, caseId: request.caseId, workflow: "", startedAt: at, finishedAt: at,
        outcome: "skipped-budget", runStatus: null, gate: "spend-cap", level: null, reason: `Today's spend cap ($${config.spend.per_day_usd}) is used up.`,
        stateMs: { total: 0, queued: 0, running: 0 }, stages: [], estimatedCostUsd: 0, billing: config.provider.billing, providers: [], attempt };
      await appendLedger(rootDir, skipped);
      log(`${caseKey(request.project, request.caseId)}: skipped, daily spend cap reached.`);
      return skipped;
    }
    log(`${caseKey(request.project, request.caseId)}: running (attempt ${attempt}, cap $${budget.toFixed(2)})…`);
    const result = await execute(rootDir, config, { ...request, budgetUsd: budget, attempt });
    if (result.level === "host" && attempt === 1 && result.outcome !== "passed") {
      await appendLedger(rootDir, result);
      log(`${caseKey(request.project, request.caseId)}: host-level ${result.gate ?? "problem"}; waiting ${config.host_retry_seconds}s and retrying once.`);
      await sleep(config.host_retry_seconds * 1000);
      attempt += 1;
      continue;
    }
    const items = await readFixItems(rootDir);
    const fixItemId = recordFixItem(items, result, config.projects[request.project]?.path ?? "", now());
    const recorded = fixItemId ? { ...result, fixItemId } : result;
    await appendLedger(rootDir, recorded);
    if (fixItemId) await writeFixItems(rootDir, items);
    log(`${caseKey(request.project, request.caseId)}: ${recorded.outcome}${recorded.gate ? ` at ${recorded.gate}` : ""} · ~$${recorded.estimatedCostUsd.toFixed(4)} estimated${fixItemId ? ` · fix item ${fixItemId}` : ""}`);
    return recorded;
  }
}

export async function runTestLoopStage(rootDir: string, stageId: string, options: { execute?: CaseExecutor; now?: () => Date; log?: (line: string) => void; only?: { project?: string; caseId?: string } } = {}): Promise<CaseResult[]> {
  const config = await loadTestLoopConfig(rootDir);
  const execute = options.execute ?? runTestLoopCase, now = options.now ?? (() => new Date()), log = options.log ?? (() => undefined);
  const stage = config.stages.find(entry => entry.id === stageId);
  if (!stage) throw Error(`Unknown test-loop stage ${stageId}.`);
  const unlocked = unlockedStages(config, await readLedger(rootDir));
  if (!unlocked.includes(stageId)) throw Error(`Stage ${stageId} is locked until the previous stage passes every case ${config.required_passes} time(s) in a row.`);
  const results: CaseResult[] = [];
  for (const project of stage.projects) {
    if (options.only?.project && options.only.project !== project) continue;
    for (const caseId of stage.cases) {
      if (options.only?.caseId && options.only.caseId !== caseId) continue;
      const result = await runAndRecord(rootDir, config, { stageId, project, caseId }, execute, now, log);
      results.push(result);
      if (result.outcome === "skipped-budget") return results;
    }
  }
  return results;
}

/** Rerun cases linked to closed fix items; resolve or reopen the items. */
export async function runTestLoopRetests(rootDir: string, options: { execute?: CaseExecutor; now?: () => Date; log?: (line: string) => void } = {}): Promise<Array<{ fixItemId: string; status: string | undefined }>> {
  const config = await loadTestLoopConfig(rootDir);
  const execute = options.execute ?? runTestLoopCase, now = options.now ?? (() => new Date()), log = options.log ?? (() => undefined);
  const byItem = new Map<string, Array<{ project: string; caseId: string }>>();
  for (const candidate of retestCandidates(await readFixItems(rootDir))) byItem.set(candidate.fixItemId, [...(byItem.get(candidate.fixItemId) ?? []), candidate]);
  const outcomes: Array<{ fixItemId: string; status: string | undefined }> = [];
  for (const [fixItemId, cases] of byItem) {
    const results: CaseResult[] = [];
    for (const entry of cases) {
      if (!config.projects[entry.project]) continue;
      const stageId = config.stages.find(stage => stage.projects.includes(entry.project) && stage.cases.includes(entry.caseId))?.id ?? "retest";
      const result = await runAndRecord(rootDir, config, { stageId, project: entry.project, caseId: entry.caseId, retestOf: fixItemId }, execute, now, log);
      results.push(result);
      if (result.outcome === "skipped-budget") break;
    }
    const items = await readFixItems(rootDir);
    const status = results.length ? applyRetest(items, fixItemId, results, now()) : undefined;
    await writeFixItems(rootDir, items);
    log(`Fix item ${fixItemId}: ${status ?? "not retested"}.`);
    outcomes.push({ fixItemId, status });
  }
  return outcomes;
}

/** Scheduled entry point: does nothing unless enabled and due. Runs retests,
 * then the highest unlocked stage. */
export async function runTestLoopTick(rootDir: string, options: { execute?: CaseExecutor; now?: () => Date; log?: (line: string) => void } = {}): Promise<{ ran: boolean; reason: string }> {
  const config = await loadTestLoopConfig(rootDir);
  const now = options.now ?? (() => new Date());
  const paths = testLoopPaths(rootDir);
  let state: { lastPassAt?: string } = {};
  try { state = JSON.parse(await fs.readFile(paths.state, "utf8")); } catch { /* First pass. */ }
  if (!config.enabled) return { ran: false, reason: "The test loop is disabled (set enabled: true in .agent-workflow/test-loop.yaml)." };
  if (!scheduleDue(config, state.lastPassAt ?? null, now())) return { ran: false, reason: `Not due: runs every ${config.cadence_hours}h.` };
  if (!config.stages.length) return { ran: false, reason: "No stages are configured." };
  await fs.mkdir(paths.dir, { recursive: true });
  await fs.writeFile(paths.state, `${JSON.stringify({ lastPassAt: now().toISOString() })}\n`);
  await runTestLoopRetests(rootDir, options);
  const unlocked = unlockedStages(config, await readLedger(rootDir));
  const stageId = unlocked.at(-1)!;
  await runTestLoopStage(rootDir, stageId, options);
  return { ran: true, reason: `Ran retests and stage ${stageId}.` };
}
