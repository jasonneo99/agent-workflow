import type { StuckItem } from "../../../../packages/storage/src/stuck-items.js";
import type { TriageProposal } from "../../../../packages/storage/src/stuck-triage.js";

const escape = (value: string) => value.replace(/[&<>"']/gu, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
const LEVEL_LABEL = { host: "Host", project: "Project", item: "Item" } as const;

/** Read-only list of blocked or failed items nothing will move on its own. */
export function renderStuckItemsHtml(items: readonly StuckItem[], hours: number, triage?: TriageProposal, deadlocks?: { total: number; last24h: number }): string {
  const counts = { host: 0, project: 0, item: 0 };
  for (const item of items) counts[item.level] += 1;
  const rows = items.map(item => `<tr><td><a href="/run?id=${encodeURIComponent(item.runId)}">${escape(item.workflowId)}</a><br><span class="muted">${escape(item.projectName)}</span></td>`
    + `<td><span class="level level-${item.level}">${LEVEL_LABEL[item.level]}</span><br><span class="muted">${escape(item.status)} · ${item.ageHours}h</span></td>`
    + `<td>${escape(item.reason)}</td><td>${escape(item.nextStep)}</td></tr>`).join("");
  const ACTION_LABEL = { "requeue-after-fix": "Requeue after fix", "dismiss-obsolete": "Dismiss as obsolete", "needs-you": "Needs you" } as const;
  const groups = triage?.groups.length ? `<h2>Proposed triage (dry run)</h2><p class="lead">Grouped by where the block lives and its cause. Nothing here is applied: each group is applied only from the CLI with its confirmation digest, and "Needs you" groups are never applied in bulk.</p>`
    + `<table><thead><tr><th scope="col">Group</th><th scope="col">Proposed action</th><th scope="col">Cause</th><th scope="col">Fix, then apply</th></tr></thead><tbody>`
    + triage.groups.map(group => `<tr><td><strong>${escape(group.groupId)}</strong><br><span class="muted">${group.count} item(s) · ${group.newestHours}-${group.oldestHours}h · ${escape(group.projects.join(", "))}</span></td>`
      + `<td><span class="level level-${group.level}">${LEVEL_LABEL[group.level]}</span> ${ACTION_LABEL[group.action]}<br><span class="muted">${escape(group.rationale)}</span></td>`
      + `<td>${escape(group.cause)}</td><td>${escape(group.fix)}${group.action === "needs-you" ? "" : `<br><code>npm run agentflow -- stuck-triage --apply ${escape(group.groupId)} --confirm ${escape(group.confirmDigest)}</code>`}</td></tr>`).join("")
    + `</tbody></table><h2>Items</h2>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stuck items · Agent Workflow</title><style>
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;color:#182334;background:#f5f7fa}body{margin:0}main{max-width:1400px;margin:auto;padding:24px 32px}a{color:#2458a8}
h1{font-size:26px;margin:0 0 6px}h2{font-size:18px;margin:26px 0 6px}code{font-size:11px;background:#eef2f8;padding:2px 5px;border-radius:4px;overflow-wrap:anywhere}.lead{color:#5b6a80;margin:0 0 18px;font-size:14px}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:18px}
.metric{border:1px solid #e0e6ef;background:white;border-radius:10px;padding:14px 18px}.metric strong{font-size:24px;display:block}.metric span{font-size:12px;color:#67768a}
table{border-collapse:collapse;width:100%;background:white;border:1px solid #dce3ed;border-radius:10px}th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:#6c7b91;padding:11px 16px;border-bottom:1px solid #e1e7ef}
td{vertical-align:top;padding:14px 16px;border-bottom:1px solid #edf1f6;font-size:13px;line-height:1.45}.muted{color:#6b7a90;font-size:12px}.level{font-weight:650;font-size:12px;border-radius:6px;padding:2px 8px}
.level-host{background:#e8f0fd;color:#24467d}.level-project{background:#fff2dc;color:#77521a}.level-item{background:#f1edf9;color:#4d3a7a}.empty{padding:22px;background:white;border:1px solid #dce3ed;border-radius:10px}
</style></head><body><main><p><a href="/queue-status">← Queue status</a></p><h1>Stuck items</h1>
<p class="lead">Blocked or failed for more than ${hours} hours with no pending approval, no later attempt and no dismissal. Each is labelled by where the block lives. This page is read-only: nothing is cancelled or requeued automatically.</p>
<div class="metrics"><div class="metric"><strong>${items.length}</strong><span>Stuck items</span></div><div class="metric"><strong>${counts.host}</strong><span>Host-level</span></div><div class="metric"><strong>${counts.project}</strong><span>Project-level</span></div><div class="metric"><strong>${counts.item}</strong><span>Item-level</span></div>${deadlocks ? `<div class="metric"><strong>${deadlocks.last24h}</strong><span>Deadlocks captured (24h) · ${deadlocks.total} in log</span></div>` : ""}</div>
${groups}${items.length ? `<table><thead><tr><th scope="col">Item</th><th scope="col">Level</th><th scope="col">Reason</th><th scope="col">Next step</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="empty">No stuck items.</p>'}
</main></body></html>`;
}
