/** Bulk triage of the stuck backlog.
 *
 * Groups the stuck-item sweep by where the block lives and by a normalized
 * cause, and proposes one action per group:
 *
 * - `requeue-after-fix`: host or project problems; fix the cause, then requeue;
 * - `dismiss-obsolete`: item-level blocks that are old or name superseded,
 *   historical or stale source;
 * - `needs-you`: everything else; nothing is proposed automatically.
 *
 * Building a proposal is read-only. Applying one group requires the group's
 * exact confirmation digest, so a group that changed since the preview is
 * refused. `needs-you` groups are never applied. */

import { createHash } from "node:crypto";

import type { BlockLevel, StuckItem } from "./stuck-items.js";

export type TriageAction = "requeue-after-fix" | "dismiss-obsolete" | "needs-you";

export interface TriageGroup {
  groupId: string;
  level: BlockLevel;
  cause: string;
  action: TriageAction;
  rationale: string;
  fix: string;
  count: number;
  projects: string[];
  oldestHours: number;
  newestHours: number;
  runIds: string[];
  sampleReason: string;
  /** Pass this back to apply the group; it changes whenever the group does. */
  confirmDigest: string;
}

export interface TriageProposal {
  kind: "agentflow_stuck_triage_proposal";
  generatedAt: string;
  olderThanHours: number;
  obsoleteAfterDays: number;
  total: number;
  groups: TriageGroup[];
}

export const OBSOLETE_AFTER_DAYS = 14;
const RATE_LIMIT = /rate[- ]limit/iu;
const DIRTY_CHECKOUT = /ENVIRONMENTAL_VERIFY_FAILURE|pre-existing uncommitted changes/iu;
const OBSOLETE_REASON = /superseded|historical|dismissed|stale source|source drift|no longer (?:exists|applies)|already (?:merged|integrated|landed)|replaced by/iu;

/** A cause signature that ignores ids, numbers, paths, hashes and quoting. */
export function causeSignature(reason: string): string {
  return reason
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<id>")
    .replace(/\b[0-9a-f]{12,64}\b/giu, "<hash>")
    .replace(/(?:file:\/\/)?(?:\/[\w.@+-]+){2,}\/?/gu, "<path>")
    .replace(/`[^`]*`/gu, "<code>")
    .replace(/"[^"]*"/gu, "<text>")
    .replace(/\d+(?:\.\d+)?/gu, "<n>")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 140);
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function proposeAction(level: BlockLevel, items: readonly StuckItem[], obsoleteAfterDays: number): { action: TriageAction; rationale: string; fix: string } {
  if (level === "host" && items.every(item => RATE_LIMIT.test(item.reason))) return { action: "requeue-after-fix", rationale: "The provider rate-limited the item; it is a temporary provider condition, not the item.",
    fix: "Wait for the provider's rate-limit window to pass (or confirm another provider is ready with `npm run doctor`), then apply this group to requeue." };
  if (level === "host" && items.every(item => DIRTY_CHECKOUT.test(item.reason))) return { action: "requeue-after-fix", rationale: "Verification failed on uncommitted changes that were already in the project checkout, outside the item's own changes.",
    fix: "Commit or discard the uncommitted files named in the cause in that project checkout (`git status`), then apply this group to requeue." };
  if (level === "host") return { action: "requeue-after-fix", rationale: "The block is on the host (Docker, provider or network), not in the item.",
    fix: "Fix the host problem named in the cause, confirm `npm run doctor` passes, then apply this group to requeue each item." };
  if (level === "project") return { action: "requeue-after-fix", rationale: "The block is in project setup or policy shared by every item in the group.",
    fix: `Run \`npm run agentflow -- project upgrade --project <dir>\` for ${items.length === 1 ? "the project" : "each project"} listed and fix the named gap, then apply this group to requeue.` };
  const obsoleteHours = obsoleteAfterDays * 24;
  const allOld = items.every(item => item.ageHours >= obsoleteHours);
  if (items.every(item => OBSOLETE_REASON.test(item.reason))) return { action: "dismiss-obsolete", rationale: "Every item names superseded, historical or stale source.",
    fix: "Apply this group to dismiss the items; each keeps its history and can be reinstated." };
  if (allOld) return { action: "dismiss-obsolete", rationale: `Every item has been stuck for more than ${obsoleteAfterDays} days with an item-level cause.`,
    fix: "Apply this group to dismiss the items, or re-queue any you still want with a narrower task." };
  return { action: "needs-you", rationale: "Item-level causes that need a decision: re-scope, fix or cancel each item.",
    fix: "Open each item, then re-queue it with a narrower task or dismiss it yourself." };
}

/** Group stuck items and propose one action per group. Read-only. */
export function buildTriageProposal(items: readonly StuckItem[], options: { olderThanHours: number; obsoleteAfterDays?: number; now?: Date }): TriageProposal {
  const obsoleteAfterDays = options.obsoleteAfterDays ?? OBSOLETE_AFTER_DAYS;
  const buckets = new Map<string, StuckItem[]>();
  for (const item of items) {
    const key = `${item.level}\u0000${causeSignature(item.reason)}`;
    buckets.set(key, [...(buckets.get(key) ?? []), item]);
  }
  const groups = [...buckets].map(([key, members]) => {
    const [level, cause] = key.split("\u0000") as [BlockLevel, string];
    const sorted = [...members].sort((a, b) => a.runId.localeCompare(b.runId));
    const groupId = digest({ level, cause }).slice(0, 12);
    const proposal = proposeAction(level, sorted, obsoleteAfterDays);
    const runIds = sorted.map(item => item.runId);
    return { groupId, level, cause, ...proposal, count: sorted.length,
      projects: [...new Set(sorted.map(item => item.projectName))].sort(),
      oldestHours: Math.max(...sorted.map(item => item.ageHours)), newestHours: Math.min(...sorted.map(item => item.ageHours)),
      runIds, sampleReason: sorted[0]!.reason,
      confirmDigest: digest({ groupId, action: proposal.action, runIds }).slice(0, 16) } satisfies TriageGroup;
  });
  const order: Record<TriageAction, number> = { "requeue-after-fix": 0, "dismiss-obsolete": 1, "needs-you": 2 };
  groups.sort((a, b) => order[a.action] - order[b.action] || b.count - a.count || a.groupId.localeCompare(b.groupId));
  return { kind: "agentflow_stuck_triage_proposal", generatedAt: (options.now ?? new Date()).toISOString(), olderThanHours: options.olderThanHours,
    obsoleteAfterDays, total: items.length, groups };
}

export interface TriageApplyHandlers {
  requeue(runId: string, reason: string): Promise<boolean>;
  dismiss(runId: string, reason: string): Promise<boolean>;
}

export interface TriageApplyResult {
  groupId: string;
  action: TriageAction;
  applied: string[];
  skipped: Array<{ runId: string; reason: string }>;
}

/** Apply exactly one previewed group. Refuses a changed group or `needs-you`. */
export async function applyTriageGroup(proposal: TriageProposal, input: { groupId: string; confirm: string; actor: string }, handlers: TriageApplyHandlers): Promise<TriageApplyResult> {
  const group = proposal.groups.find(item => item.groupId === input.groupId);
  if (!group) throw Error(`No stuck group ${input.groupId} in the current backlog; preview again.`);
  if (group.action === "needs-you") throw Error(`Group ${group.groupId} needs a per-item decision and is never applied in bulk.`);
  if (input.confirm !== group.confirmDigest) throw Error(`Group ${group.groupId} changed since the preview (confirm ${group.confirmDigest} now). Preview again before applying.`);
  if (!input.actor.trim()) throw Error("An actor is required.");
  const reason = `Bulk stuck triage (${group.action}) of group ${group.groupId} confirmed by ${input.actor}: ${group.cause}`.slice(0, 1000);
  const result: TriageApplyResult = { groupId: group.groupId, action: group.action, applied: [], skipped: [] };
  for (const runId of group.runIds) {
    try {
      const done = group.action === "requeue-after-fix" ? await handlers.requeue(runId, reason) : await handlers.dismiss(runId, reason);
      if (done) result.applied.push(runId); else result.skipped.push({ runId, reason: "The run was no longer in a state this action accepts." });
    } catch (error) {
      result.skipped.push({ runId, reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
    }
  }
  return result;
}
