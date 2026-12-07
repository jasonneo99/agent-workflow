import { withClient } from "./client.js";

/** Where a stuck item's block lives: the host it ran on, its project's setup,
 * or the item itself. */
export type BlockLevel = "host" | "project" | "item";

export interface StuckItem {
  runId: string;
  status: string;
  workflowId: string;
  projectName: string;
  projectRootUri: string;
  since: string;
  ageHours: number;
  level: BlockLevel;
  reason: string;
  nextStep: string;
}

export const STUCK_ITEM_HOURS = 72;

const HOST = /failed to connect to the docker API|Cannot connect to the Docker daemon|docker\.sock|unable to resolve docker endpoint|context not found|spawn docker ENOENT|docker: command not found|Waiting on host|host stayed unavailable|Provider service is unavailable|Provider rate limit|rate[- ]limited|circuit is cooling down|Provider availability is held|Provider health probe|ENVIRONMENTAL_VERIFY_FAILURE|pre-existing uncommitted changes outside this run's footprint/iu;
const PROJECT = /Admission preflight|setup gap|Repair commits are not enabled|execution\.environments|environment profile|not allowed by project policy|blocked pattern|allowed_write_paths|project\.yaml|acceptance contract|exact source scope|Provider authentication failed|Provider configuration is incomplete|billing is not configured|account quota|already failed before the change|test-suite repair|declared environment binding/iu;

/** Classify a block from its reason and the run's marker receipts. */
export function classifyBlockLevel(reason: string | null | undefined, markers: readonly string[] = []): BlockLevel {
  if (markers.includes("stage_waiting_on_host") || markers.includes("host_readiness_alert") || HOST.test(reason ?? "")) return "host";
  if (markers.includes("project_test_suite_repair_needed") || markers.includes("preexisting_test_failures") || PROJECT.test(reason ?? "")) return "project";
  return "item";
}

export function stuckItemNextStep(item: { level: BlockLevel; runId: string; projectRootUri: string }): string {
  if (item.level === "host") return `Fix the host problem named in the reason (Docker, provider or network), then re-queue the item, for example \`npm run agentflow -- resume-run --run ${item.runId} --include-failed\`, or cancel it.`;
  if (item.level === "project") return `Fix the project setup named in the reason (\`npm run agentflow -- project upgrade --project ${JSON.stringify(item.projectRootUri)}\` lists setup gaps), then re-queue or cancel the item.`;
  return `Review the item's evidence at /run?id=${item.runId}, then re-queue it with a narrower task or cancel it.`;
}

/** Read-only: blocked or failed runs older than `olderThanHours` that nothing
 * will move on its own: no pending approval, no later attempt in the same
 * family, not dismissed, withdrawn or suppressed, and not a coordinator child
 * whose original family carries it. Nothing is cancelled or requeued. */
export async function listStuckItems(input: { olderThanHours?: number; limit?: number; projectRootUri?: string } = {}): Promise<StuckItem[]> {
  const hours = Math.max(1, Math.min(24 * 365, Math.floor(input.olderThanHours ?? STUCK_ITEM_HOURS)));
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)));
  const rows = await withClient(async client => (await client.query<{ runId: string; status: string; workflowId: string; projectName: string; projectRootUri: string;
    since: string; ageHours: number; reason: string | null; markers: string[] }>(
    `select wr.id::text "runId", wr.status, wr.workflow_id "workflowId", p.name "projectName", p.root_uri "projectRootUri",
       coalesce(wr.finished_at, wr.updated_at)::text since,
       floor(extract(epoch from (now() - coalesce(wr.finished_at, wr.updated_at))) / 3600)::int "ageHours",
       (select coalesce(nullif(ar.metadata->>'failureReason',''), nullif(ar.metadata->>'reason',''), ar.summary) from action_receipts ar
         where ar.run_id=wr.id and ar.action_type in ('stage_blocked','stage_failed') order by ar.created_at desc, ar.id desc limit 1) reason,
       array(select distinct ar.action_type from action_receipts ar where ar.run_id=wr.id
         and ar.action_type in ('stage_waiting_on_host','host_readiness_alert','preexisting_test_failures','project_test_suite_repair_needed')) markers
     from workflow_runs wr join projects p on p.id=wr.project_id
     where wr.status in ('blocked','failed') and coalesce(wr.finished_at, wr.updated_at) < now() - ($1::int * interval '1 hour')
       and ($3::text is null or p.root_uri=$3)
       and not (coalesce(wr.evaluation_metadata,'{}'::jsonb) ? 'queueCoordinatorClaimId')
       and not exists(select 1 from action_approvals a where a.run_id=wr.id and a.status='pending')
       and not exists(select 1 from workflow_runs later where later.run_set_id=wr.run_set_id and later.id<>wr.id and later.started_at>wr.started_at)
       and not exists(select 1 from action_receipts s where s.run_id=wr.id
         and s.action_type in ('failed_run_dismissed','workflow_run_withdrawn','operator_run_withdrawal','workflow_supervisor_repair_suppressed'))
     order by coalesce(wr.finished_at, wr.updated_at), wr.id limit $2`, [hours, limit, input.projectRootUri ?? null])).rows);
  return rows.map(row => {
    const level = classifyBlockLevel(row.reason, row.markers);
    const reason = (row.reason ?? "No block reason was recorded.").replace(/\s+/gu, " ").slice(0, 500);
    return { runId: row.runId, status: row.status, workflowId: row.workflowId, projectName: row.projectName, projectRootUri: row.projectRootUri,
      since: row.since, ageHours: Number(row.ageHours), level, reason, nextStep: stuckItemNextStep({ level, runId: row.runId, projectRootUri: row.projectRootUri }) };
  });
}

export function summarizeStuckItems(items: readonly StuckItem[]): { total: number; host: number; project: number; item: number } {
  return { total: items.length, host: items.filter(i => i.level === "host").length, project: items.filter(i => i.level === "project").length, item: items.filter(i => i.level === "item").length };
}

/** An approval that was approved but never executed, while the stage that
 * asked for it stays parked: a parked stage only wakes on execution. */
export interface ApprovedAwaitingExecution {
  approvalId: string;
  runId: string;
  projectName: string;
  actionType: string;
  target: string;
  decidedBy: string | null;
  ageHours: number;
}

export async function listApprovedAwaitingExecution(input: { olderThanHours?: number; limit?: number } = {}): Promise<ApprovedAwaitingExecution[]> {
  const hours = Math.max(0, Math.min(24 * 365, Math.floor(input.olderThanHours ?? 1)));
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)));
  return withClient(async client => (await client.query<ApprovedAwaitingExecution>(
    `select a.id::text "approvalId", a.run_id::text "runId", p.name "projectName", a.action_type "actionType", a.target, a.decided_by "decidedBy",
       floor(extract(epoch from (now() - coalesce(a.decided_at, a.updated_at))) / 3600)::int "ageHours"
     from action_approvals a join workflow_tasks wt on wt.id=a.task_id and wt.run_id=a.run_id
     join workflow_runs wr on wr.id=a.run_id join projects p on p.id=wr.project_id
     where a.status='approved' and a.executed_at is null and wt.status='queued' and wt.available_at='infinity'::timestamptz
       and wr.status in ('queued','leased','running') and coalesce(a.decided_at, a.updated_at) < now() - ($1::int * interval '1 hour')
     order by coalesce(a.decided_at, a.updated_at), a.id limit $2`, [hours, limit])).rows.map(row => ({ ...row, ageHours: Number(row.ageHours) })));
}
