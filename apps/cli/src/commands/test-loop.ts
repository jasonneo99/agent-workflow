import type { Command } from "commander";

import { loadTestLoopConfig, readFixItems, readLedger, summarizeThroughput, testLoopPaths, unlockedStages, writeFixItems } from "../lib/test-loop.js";
import { runTestLoopRetests, runTestLoopStage, runTestLoopTick } from "../lib/test-loop-orchestrator.js";

/** Per-project test → monitor → fix → retest loop. Ships disabled; every
 * case runs in a throwaway clone and database and can never push or deploy. */
export function registerTestLoopCommands(program: Command, ctx: { rootDir: string }): void {
  const loop = program.command("test-loop").description("Per-project test → monitor → fix → retest loop in throwaway clones (disabled by default)");
  const log = (line: string) => console.log(line);

  loop.command("status").description("Show the loop's config, rollout, throughput and open fix items")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const config = await loadTestLoopConfig(ctx.rootDir);
      const ledger = await readLedger(ctx.rootDir), items = await readFixItems(ctx.rootDir);
      const summary = summarizeThroughput(config, ledger, items);
      const unlocked = unlockedStages(config, ledger);
      if (options.json) { console.log(JSON.stringify({ enabled: config.enabled, configPath: testLoopPaths(ctx.rootDir).config, stages: config.stages.map(stage => ({ id: stage.id, unlocked: unlocked.includes(stage.id) })), summary, fixItems: items }, null, 2)); return; }
      console.log(`Test loop: ${config.enabled ? `enabled, every ${config.cadence_hours}h` : "disabled"} · cap $${config.spend.per_run_usd}/run, $${config.spend.per_day_usd}/day · provider billing ${config.provider.billing}`);
      console.log(`Stages: ${config.stages.map(stage => `${stage.id}${unlocked.includes(stage.id) ? "" : " (locked)"}`).join(", ") || "none configured"}`);
      console.log(`Last ${summary.windowDays} days: ${summary.runs} case run(s), ${summary.passed} passed${summary.completionRate === null ? "" : ` (${Math.round(summary.completionRate * 100)}%)`}, ~$${summary.spendWindowUsd.toFixed(4)} estimated; today ~$${summary.spendTodayUsd.toFixed(4)}.`);
      if (summary.topBlockers.length) console.log(`Top blockers: ${summary.topBlockers.map(entry => `${entry.gate} ×${entry.count}`).join(", ")}`);
      for (const item of items.filter(entry => entry.status !== "resolved")) console.log(`- ${item.id} [${item.status}] ${item.level} ${item.project}: ${item.cause} (×${item.occurrences})\n  ${item.fix}`);
    });

  loop.command("run").description("Run one rollout stage now, one case at a time (works while the schedule is disabled)")
    .requiredOption("--stage <id>", "stage id from .agent-workflow/test-loop.yaml")
    .option("--project <id>", "only this project of the stage")
    .option("--case <id>", "only this case of the stage")
    .action(async (options: { stage: string; project?: string; case?: string }) => {
      const results = await runTestLoopStage(ctx.rootDir, options.stage, { log, only: { project: options.project, caseId: options.case } });
      const passed = results.filter(result => result.outcome === "passed").length;
      console.log(`Stage ${options.stage}: ${passed}/${results.length} passed · ~$${results.reduce((total, result) => total + result.estimatedCostUsd, 0).toFixed(4)} estimated.`);
    });

  loop.command("retest").description("Rerun cases whose fix items were closed; resolve or reopen them")
    .action(async () => { const done = await runTestLoopRetests(ctx.rootDir, { log }); if (!done.length) console.log("No closed fix items to retest."); });

  loop.command("tick").description("Scheduled entry point: does nothing unless enabled and due")
    .action(async () => { const result = await runTestLoopTick(ctx.rootDir, { log }); console.log(result.reason); });

  const fix = loop.command("fix").description("List or close the loop's deduplicated fix items");
  fix.command("list").description("List fix items").action(async () => {
    const items = await readFixItems(ctx.rootDir);
    if (!items.length) { console.log("No fix items."); return; }
    for (const item of items) console.log(`${item.id} [${item.status}] ${item.level} ${item.project} ×${item.occurrences}: ${item.cause}\n  cases: ${item.cases.join(", ")}\n  ${item.fix}`);
  });
  fix.command("close").description("Mark a fix item fixed so its cases are retested").argument("<id>")
    .option("--note <text>", "what was fixed")
    .action(async (id: string, options: { note?: string }) => {
      const items = await readFixItems(ctx.rootDir);
      const item = items.find(entry => entry.id === id);
      if (!item) throw new Error(`Unknown fix item ${id}.`);
      if (item.status !== "open") throw new Error(`Fix item ${id} is ${item.status}.`);
      item.status = "closed"; item.closedAt = new Date().toISOString(); if (options.note) item.note = options.note.slice(0, 500);
      await writeFixItems(ctx.rootDir, items);
      console.log(`Closed ${id}; run \`npm run agentflow -- test-loop retest\` to rerun ${item.cases.join(", ")}.`);
    });
}
