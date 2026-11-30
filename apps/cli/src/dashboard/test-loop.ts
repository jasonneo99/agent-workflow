import type { CaseResult, FixItem, ThroughputSummary } from "../lib/test-loop.js";

const escape = (value: string) => value.replace(/[&<>"']/gu, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
const seconds = (ms: number) => ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`;
const usd = (value: number) => `$${value.toFixed(value < 1 ? 4 : 2)}`;

/** Read-only throughput panel for the per-project test loop. */
export function renderTestLoopHtml(input: { enabled: boolean; cadenceHours: number; stages: Array<{ id: string; unlocked: boolean }>; summary: ThroughputSummary; recent: readonly CaseResult[]; fixItems: readonly FixItem[] }): string {
  const { summary } = input;
  const rate = summary.completionRate === null ? "—" : `${Math.round(summary.completionRate * 100)}%`;
  const blockers = summary.topBlockers.length ? `<ul>${summary.topBlockers.map(entry => `<li><strong>${escape(entry.gate)}</strong> ×${entry.count}</li>`).join("")}</ul>` : '<p class="muted">None this week.</p>';
  const recent = input.recent.slice(-20).reverse().map(result => `<tr><td>${escape(result.project)}/${escape(result.caseId)}<br><span class="muted">${escape(result.stageId)} · ${escape(result.startedAt.slice(0, 16).replace("T", " "))}</span></td>`
    + `<td><span class="outcome outcome-${result.outcome === "passed" ? "pass" : "fail"}">${escape(result.outcome)}</span>${result.gate ? `<br><span class="muted">${escape(result.gate)}${result.level ? ` · ${escape(result.level)}` : ""}</span>` : ""}</td>`
    + `<td>${seconds(result.stateMs.total)}<br><span class="muted">queued ${seconds(result.stateMs.queued)} · running ${seconds(result.stateMs.running)}</span></td>`
    + `<td>${usd(result.estimatedCostUsd)}<br><span class="muted">${escape(result.billing)}${result.providers.length ? ` · ${escape(result.providers.join(", "))}` : ""}</span></td>`
    + `<td>${escape(result.reason ?? "")}</td></tr>`).join("");
  const fixes = input.fixItems.filter(item => item.status !== "resolved").map(item => `<tr><td>${escape(item.id)}<br><span class="muted">${escape(item.status)} · ${escape(item.level)} · ×${item.occurrences}</span></td><td>${escape(item.project)}</td><td>${escape(item.cause)}</td><td>${escape(item.fix)}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test loop · Agent Workflow</title><style>
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;color:#182334;background:#f5f7fa}body{margin:0}main{max-width:1400px;margin:auto;padding:24px 32px}a{color:#2458a8}
h1{font-size:26px;margin:0 0 6px}h2{font-size:18px;margin:26px 0 8px}.lead{color:#5b6a80;margin:0 0 18px;font-size:14px}.metrics{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-bottom:18px}
.metric{border:1px solid #e0e6ef;background:white;border-radius:10px;padding:14px 18px}.metric strong{font-size:24px;display:block}.metric span{font-size:12px;color:#67768a}
table{border-collapse:collapse;width:100%;background:white;border:1px solid #dce3ed;border-radius:10px}th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:#6c7b91;padding:11px 16px;border-bottom:1px solid #e1e7ef}
td{vertical-align:top;padding:12px 16px;border-bottom:1px solid #edf1f6;font-size:13px;line-height:1.45;overflow-wrap:anywhere}.muted{color:#6b7a90;font-size:12px}.outcome{font-weight:650;font-size:12px;border-radius:6px;padding:2px 8px}
.outcome-pass{background:#e6f4ec;color:#1f6141}.outcome-fail{background:#fdecee;color:#8a2d36}.panel{background:white;border:1px solid #dce3ed;border-radius:10px;padding:14px 18px}.stages span{margin-right:10px}
@media(max-width:800px){.metrics{grid-template-columns:repeat(2,1fr)}main{padding:16px}}
</style></head><body><main><p><a href="/queue-status">← Queue status</a></p><h1>Test loop throughput</h1>
<p class="lead">Per-project cases in throwaway clones and databases. Schedule: ${input.enabled ? `enabled, every ${input.cadenceHours}h` : "disabled"}. This page is read-only; run stages with <code>npm run agentflow -- test-loop run --stage &lt;id&gt;</code>.</p>
<div class="metrics"><div class="metric"><strong>${rate}</strong><span>Completion rate, ${summary.windowDays} days (${summary.passed}/${summary.runs})</span></div>
<div class="metric"><strong>${summary.avgMs ? seconds(summary.avgMs.total) : "—"}</strong><span>Average time per case${summary.avgMs ? ` · queued ${seconds(summary.avgMs.queued)} · running ${seconds(summary.avgMs.running)}` : ""}</span></div>
<div class="metric"><strong>${usd(summary.spendTodayUsd)}</strong><span>Estimated spend today of ${usd(summary.perDayCapUsd)} cap</span></div>
<div class="metric"><strong>${usd(summary.spendWindowUsd)}</strong><span>Estimated spend, ${summary.windowDays} days</span></div>
<div class="metric"><strong>${summary.openFixItems}</strong><span>Open fix items</span></div></div>
<div class="panel"><h2 style="margin-top:0">Top blockers this week</h2>${blockers}<p class="stages muted">Rollout: ${input.stages.map(stage => `<span>${escape(stage.id)} ${stage.unlocked ? "unlocked" : "locked"}</span>`).join("") || "no stages configured"}</p></div>
<h2>Recent cases</h2>${recent ? `<table><thead><tr><th scope="col">Case</th><th scope="col">Outcome</th><th scope="col">Time in state</th><th scope="col">Estimated cost</th><th scope="col">Reason</th></tr></thead><tbody>${recent}</tbody></table>` : '<p class="panel">No cases have run yet.</p>'}
<h2>Fix items</h2>${fixes ? `<table><thead><tr><th scope="col">Item</th><th scope="col">Project</th><th scope="col">Cause</th><th scope="col">Fix</th></tr></thead><tbody>${fixes}</tbody></table>` : '<p class="panel">No open fix items.</p>'}
</main></body></html>`;
}
