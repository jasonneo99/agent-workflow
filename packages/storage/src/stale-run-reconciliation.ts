/** Find runs left queued/leased/running although every child task is terminal,
 * and move each one to the terminal status its tasks imply. */
import { withClient } from "./client.js";
import { withDeadlockRetry } from "./deadlock-retry.js";
import { appendActionReceipt } from "./receipt-writer.js";
import type { WorkflowRunState } from "./run-state-machine.js";
import { transitionWorkflowRun } from "./run-transitions.js";

export interface StaleTerminalWorkflowRun {
  runId: string;
  workflowId: string;
  runStatus: string;
  task: string;
  projectRootUri: string;
  startedAt: string | null;
  finishedAt: string | null;
  totalTasks: number;
  queuedTasks: number;
  runningTasks: number;
  completedTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  recommendedStatus: "completed" | "cancelled";
}

export interface StaleRunReconciliationResult {
  kind: "agentflow_stale_run_reconciliation_result";
  generatedAt: string;
  mode: "preview" | "execute";
  candidates: StaleTerminalWorkflowRun[];
  reconciled: Array<{
    runId: string;
    status: "completed" | "cancelled";
    updated: boolean;
  }>;
}

export async function listStaleTerminalWorkflowRuns(limit = 50): Promise<StaleTerminalWorkflowRun[]> {
  return withClient(async (client) => {
    const result = await client.query<Omit<StaleTerminalWorkflowRun, "recommendedStatus">>(
      `select
         wr.id::text as "runId",
         wr.workflow_id as "workflowId",
         wr.status as "runStatus",
         wr.task,
         p.root_uri as "projectRootUri",
         wr.started_at::text as "startedAt",
         wr.finished_at::text as "finishedAt",
         count(wt.*)::int as "totalTasks",
         count(*) filter (where wt.status = 'queued')::int as "queuedTasks",
         count(*) filter (where wt.status in ('leased','running'))::int as "runningTasks",
         count(*) filter (where wt.status = 'completed')::int as "completedTasks",
         count(*) filter (where wt.status = 'failed')::int as "failedTasks",
         count(*) filter (where wt.status = 'cancelled')::int as "cancelledTasks"
       from workflow_runs wr
       join projects p on p.id = wr.project_id
       join workflow_tasks wt on wt.run_id = wr.id
       where wr.status in ('queued', 'leased', 'running')
       group by wr.id, p.id
       having count(*) > 0
          and count(*) filter (where wt.status in ('queued', 'leased', 'running', 'failed')) = 0
       order by wr.started_at asc
       limit $1`,
      [limit]
    );
    return result.rows.map((row) => ({
      ...row,
      recommendedStatus: row.completedTasks > 0 ? "completed" : "cancelled"
    }));
  });
}

export async function reconcileStaleTerminalWorkflowRuns(input: {
  execute: boolean;
  limit?: number;
  actor?: string;
}): Promise<StaleRunReconciliationResult> {
  // Lock candidate runs in one fixed order (by id) so this lane cannot form a
  // lock cycle with another multi-run writer.
  const candidates = (await listStaleTerminalWorkflowRuns(input.limit ?? 50)).sort((a, b) => a.runId.localeCompare(b.runId));
  let reconciled: StaleRunReconciliationResult["reconciled"] = [];
  if (!input.execute) {
    return {
      kind: "agentflow_stale_run_reconciliation_result",
      generatedAt: new Date().toISOString(),
      mode: "preview",
      candidates,
      reconciled
    };
  }

  // A run another transaction holds is skipped (reported updated: false) and
  // picked up by a later pass; a detected deadlock retries the whole pass once.
  await withDeadlockRetry(() => withClient(async (client) => {
    reconciled = [];
    await client.query("begin");
    try {
      for (const candidate of candidates) {
        const eligible = await client.query<{ id: string; status: WorkflowRunState }>(
          `select wr.id::text, wr.status
           from workflow_runs wr
           where wr.id = $1::uuid
             and wr.status in ('queued', 'leased', 'running')
             and exists (
               select 1
               from workflow_tasks any_task
               where any_task.run_id = wr.id
             )
             and not exists (
               select 1
               from workflow_tasks active
               where active.run_id = wr.id
                 and active.status in ('queued', 'leased', 'running', 'failed')
             )
             and (
               ($2::text = 'completed' and exists (
                 select 1
                 from workflow_tasks completed_task
                 where completed_task.run_id = wr.id
                   and completed_task.status = 'completed'
               ))
               or
               ($2::text = 'cancelled' and not exists (
                 select 1
                 from workflow_tasks completed_task
                 where completed_task.run_id = wr.id
                   and completed_task.status = 'completed'
               ))
             )
           for update of wr skip locked`,
          [candidate.runId, candidate.recommendedStatus]
        );
        let updated = false;
        if (eligible.rows[0]) {
          const currentStatus = eligible.rows[0].status;
          // Reconciliation must preserve the authoritative lifecycle even when
          // an interrupted worker left a queued/leased parent behind terminal
          // child tasks. Advance through the missing non-terminal states rather
          // than attempting the forbidden queued -> completed shortcut.
          if (candidate.recommendedStatus === "completed" && currentStatus === "queued") {
            await transitionWorkflowRun(client, {
              runId: candidate.runId,
              to: "leased",
              actor: input.actor ?? "system",
              reason: "Reconciliation restored the missing parent lease state for terminal child tasks.",
              idempotencyKey: "stale-run-reconcile:leased"
            });
          }
          if (candidate.recommendedStatus === "completed" && (currentStatus === "queued" || currentStatus === "leased")) {
            await transitionWorkflowRun(client, {
              runId: candidate.runId,
              to: "running",
              actor: input.actor ?? "system",
              reason: "Reconciliation restored the missing parent running state for terminal child tasks.",
              idempotencyKey: "stale-run-reconcile:running"
            });
          }
          await transitionWorkflowRun(client, {
            runId: candidate.runId,
            to: candidate.recommendedStatus,
            actor: input.actor ?? "system",
            reason: "All child tasks were terminal during reconciliation.",
            idempotencyKey: `stale-run-reconcile:${candidate.recommendedStatus}`
          });
          updated = true;
        }
        reconciled.push({
          runId: candidate.runId,
          status: candidate.recommendedStatus,
          updated
        });
        if (updated) {
          await appendActionReceipt(client, {
        runId: candidate.runId,
        agentId: "workflow-orchestrator",
        actionType: "stale_run_reconciled",
        target: candidate.runId,
        summary: `Reconciled stale ${candidate.runStatus} run to ${candidate.recommendedStatus} because all child tasks were terminal.`,
        metadata: JSON.stringify({
                actor: input.actor ?? "system",
                previousStatus: candidate.runStatus,
                newStatus: candidate.recommendedStatus,
                totalTasks: candidate.totalTasks,
                completedTasks: candidate.completedTasks,
                cancelledTasks: candidate.cancelledTasks
              })
      });
        }
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }));

  return {
    kind: "agentflow_stale_run_reconciliation_result",
    generatedAt: new Date().toISOString(),
    mode: "execute",
    candidates,
    reconciled
  };
}
