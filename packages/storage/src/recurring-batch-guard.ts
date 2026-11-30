import type pg from "pg";

import { withClient } from "./client.js";
import { appendActionReceipt } from "./receipt-writer.js";

/** A recurring batch is the same workflow queued for the same project by the
 * same requester on consecutive days. After two consecutive days on which it
 * ran and every run failed or blocked, new items are paused until a run
 * succeeds or the owner resumes the batch, so a broken schedule stops spending
 * provider time on repeats of the same failure. An item identical to one from
 * the same batch that is still failing or blocked is not queued again. */
export const RECURRING_BATCH_FAILED_DAYS = 2;

export interface RecurringBatchKey { projectRootUri: string; workflowId: string; requester?: string | null; requesterChannel?: string | null }

export class RecurringBatchPausedError extends Error {
  constructor(message: string, readonly key: string) { super(message); this.name = "RecurringBatchPausedError"; }
}

export function recurringBatchKey(input: RecurringBatchKey): string {
  return JSON.stringify([input.projectRootUri, input.workflowId, input.requester ?? null, input.requesterChannel ?? "dashboard"]);
}

/** Null when the batch may run; otherwise the reason it is paused. */
export async function recurringBatchPauseReason(client: pg.Client, input: RecurringBatchKey): Promise<string | null> {
  const key = recurringBatchKey(input);
  const row = (await client.query<{ failed_days: number; days: number; succeeded_since: boolean; resumed: boolean }>(
    `with batch as (
       select r.status, r.started_at from workflow_runs r join projects p on p.id=r.project_id
        where p.root_uri=$1 and r.workflow_id=$2 and r.requester is not distinct from $3 and r.requester_channel=$4
          and r.started_at >= date_trunc('day', now()) - ($5::int * interval '1 day')),
     days as (
       select date_trunc('day', started_at) d, bool_and(status in ('failed','blocked')) all_failed from batch
        where started_at < date_trunc('day', now()) group by 1)
     select (select count(*) filter (where all_failed) from days)::int failed_days, (select count(*) from days)::int days,
       exists(select 1 from batch where status='completed') succeeded_since,
       exists(select 1 from action_receipts where action_type='recurring_batch_resumed' and target=$6
         and created_at >= date_trunc('day', now()) - ($5::int * interval '1 day')) resumed`,
    [input.projectRootUri, input.workflowId, input.requester ?? null, input.requesterChannel ?? "dashboard", RECURRING_BATCH_FAILED_DAYS, key])).rows[0]!;
  if (row.days < RECURRING_BATCH_FAILED_DAYS || row.failed_days < RECURRING_BATCH_FAILED_DAYS || row.succeeded_since || row.resumed) return null;
  return `Recurring batch paused: every ${input.workflowId} run queued by this requester for this project failed or blocked on each of the last `
    + `${RECURRING_BATCH_FAILED_DAYS} days. Fix the cause shown on those runs, then resume with `
    + `\`npm run agentflow -- recurring-batch resume --project "${input.projectRootUri}" --workflow ${input.workflowId}\`. No run was created.`;
}

export class RecurringBatchDuplicateError extends Error {
  constructor(message: string, readonly runId: string) { super(message); this.name = "RecurringBatchDuplicateError"; }
}

/** Whitespace- and case-insensitive task identity within one batch. */
export const batchTaskIdentity = (task: string) => task.trim().replace(/\s+/gu, " ").toLowerCase();

/** Null when the batch may queue this task; otherwise why an identical item
 * from the same batch is still failing or blocked. A run stops counting once
 * it is dismissed, withdrawn or replaced, or once the task has completed in a
 * later run. */
export async function recurringBatchDuplicateReason(client: pg.Client, input: RecurringBatchKey & { task: string }): Promise<{ runId: string; reason: string } | null> {
  const row = (await client.query<{ id: string; status: string }>(
    `select r.id::text, r.status from workflow_runs r join projects p on p.id=r.project_id
      where p.root_uri=$1 and r.workflow_id=$2 and r.requester is not distinct from $3 and r.requester_channel=$4
        and r.status in ('failed','blocked') and r.replacement_run_id is null
        and regexp_replace(lower(btrim(r.task)), '\\s+', ' ', 'g') = $5
        and not exists(select 1 from action_receipts d where d.run_id=r.id and d.action_type in ('failed_run_dismissed','workflow_run_withdrawn'))
        and not exists(select 1 from workflow_runs later where later.project_id=r.project_id and later.workflow_id=r.workflow_id
          and later.status='completed' and later.started_at > r.started_at
          and regexp_replace(lower(btrim(later.task)), '\\s+', ' ', 'g') = $5)
      order by r.started_at desc, r.id desc limit 1`,
    [input.projectRootUri, input.workflowId, input.requester ?? null, input.requesterChannel ?? "dashboard", batchTaskIdentity(input.task)])).rows[0];
  if (!row) return null;
  return { runId: row.id, reason: `Recurring batch item not queued: an identical ${input.workflowId} item from this batch (run ${row.id}) is still ${row.status}. `
    + `Fix and resume that run, or dismiss it (\`npm run agentflow -- dismiss ${row.id}\`), before queueing it again. No run was created.` };
}

/** Owner action: allow a paused recurring batch to run again. The receipt is
 * appended to the batch's latest run, whose chain records the resume. */
export async function resumeRecurringBatch(input: RecurringBatchKey & { actor: string; reason?: string }): Promise<{ key: string; runId: string | null }> {
  const key = recurringBatchKey(input);
  return withClient(async client => {
    await client.query("begin");
    try {
      const latest = (await client.query<{ id: string }>(
        `select r.id from workflow_runs r join projects p on p.id=r.project_id
          where p.root_uri=$1 and r.workflow_id=$2 and r.requester is not distinct from $3 and r.requester_channel=$4
          order by r.started_at desc, r.id desc limit 1`,
        [input.projectRootUri, input.workflowId, input.requester ?? null, input.requesterChannel ?? "dashboard"])).rows[0];
      if (!latest) { await client.query("rollback"); return { key, runId: null }; }
      await appendActionReceipt(client, { runId: latest.id, agentId: "workflow-orchestrator", actionType: "recurring_batch_resumed", target: key,
        summary: `Recurring ${input.workflowId} batch resumed by ${input.actor}; new items may be queued again.`,
        metadata: JSON.stringify({ level: "project", key, workflowId: input.workflowId, requester: input.requester ?? null,
          requesterChannel: input.requesterChannel ?? "dashboard", actor: input.actor, reason: input.reason ?? null }) });
      await client.query("commit");
      return { key, runId: latest.id };
    } catch (error) { await client.query("rollback"); throw error; }
  });
}
