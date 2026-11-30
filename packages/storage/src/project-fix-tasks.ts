/** One "fix this project" task per project-level cause.
 *
 * When a stage blocks for a project-level reason (setup gap, policy,
 * pre-existing test failures; see classifyBlockLevel), the run is attached to
 * the single open fix task for that project and normalized cause instead of
 * each blocked item asking for the same fix. Resolving the task resumes every
 * dependent run that is still blocked or failed, through checkpoint resume, so
 * each keeps its history.
 *
 * The two tables are additive and created only by `migrate-storage`. Until
 * then attaching is a no-op and listing returns nothing; attaching is best
 * effort and never changes how the stage itself blocked. */

import type pg from "pg";

import { withClient } from "./client.js";
import { classifyBlockLevel, stuckItemNextStep } from "./stuck-items.js";
import { causeSignature } from "./stuck-triage.js";

export const projectFixTasksSchemaSql = `
CREATE TABLE IF NOT EXISTS project_fix_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  cause_key text NOT NULL,
  cause text NOT NULL,
  fix text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  occurrences integer NOT NULL DEFAULT 1,
  opened_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text,
  resolution_note text
);
CREATE UNIQUE INDEX IF NOT EXISTS project_fix_tasks_open_cause_idx ON project_fix_tasks(project_id, cause_key) WHERE status='open';
CREATE TABLE IF NOT EXISTS project_fix_dependents (
  fix_task_id uuid NOT NULL REFERENCES project_fix_tasks(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  attached_at timestamptz NOT NULL DEFAULT now(),
  resumed_at timestamptz,
  resume_outcome text,
  PRIMARY KEY (fix_task_id, run_id)
);
`;

export interface ProjectFixTask {
  id: string;
  projectName: string;
  projectRootUri: string;
  cause: string;
  fix: string;
  status: "open" | "resolved";
  occurrences: number;
  openedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  dependents: Array<{ runId: string; status: string; resumedAt: string | null; resumeOutcome: string | null }>;
}

async function tablesExist(client: Pick<pg.ClientBase, "query">): Promise<boolean> {
  const row = (await client.query<{ ok: boolean }>("select to_regclass('project_fix_tasks') is not null and to_regclass('project_fix_dependents') is not null ok")).rows[0];
  return row?.ok === true;
}

/** Attach a blocked run to its project's open fix task for this cause. Returns the task id, or null when the block is not project-level or the tables are absent. */
export async function attachProjectFixTask(input: { runId: string; reason: string; markers?: readonly string[] }): Promise<string | null> {
  if (classifyBlockLevel(input.reason, input.markers ?? []) !== "project") return null;
  return withClient(async client => {
    if (!await tablesExist(client)) return null;
    const run = (await client.query<{ project_id: string; root_uri: string }>(
      "select r.project_id::text, p.root_uri from workflow_runs r join projects p on p.id=r.project_id where r.id=$1::uuid", [input.runId])).rows[0];
    if (!run) return null;
    const cause = causeSignature(input.reason);
    const causeKey = cause.toLowerCase();
    const fix = stuckItemNextStep({ level: "project", runId: input.runId, projectRootUri: run.root_uri });
    await client.query("begin");
    try {
      const task = (await client.query<{ id: string }>(
        `insert into project_fix_tasks(project_id, cause_key, cause, fix) values ($1::uuid, $2, $3, $4)
         on conflict (project_id, cause_key) where status='open'
         do update set occurrences=project_fix_tasks.occurrences+1, last_seen_at=now()
         returning id::text`, [run.project_id, causeKey, cause, fix])).rows[0]!;
      await client.query(`insert into project_fix_dependents(fix_task_id, run_id) values ($1::uuid, $2::uuid) on conflict do nothing`, [task.id, input.runId]);
      await client.query("commit");
      return task.id;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

/** Best-effort attach for the worker's block path: never throws. */
export async function attachProjectFixTaskQuietly(input: { runId: string; reason: string; markers?: readonly string[] }): Promise<void> {
  try { await attachProjectFixTask(input); } catch { /* The block itself already committed; a missing fix task is not a block failure. */ }
}

export async function listProjectFixTasks(input: { status?: "open" | "resolved" | "all"; projectRootUri?: string; limit?: number } = {}): Promise<ProjectFixTask[]> {
  const status = input.status ?? "open";
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)));
  return withClient(async client => {
    if (!await tablesExist(client)) return [];
    const rows = (await client.query<Omit<ProjectFixTask, "dependents"> & { dependents: ProjectFixTask["dependents"] | null }>(
      `select t.id::text id, p.name "projectName", p.root_uri "projectRootUri", t.cause, t.fix, t.status, t.occurrences,
          t.opened_at::text "openedAt", t.last_seen_at::text "lastSeenAt", t.resolved_at::text "resolvedAt",
          (select json_agg(json_build_object('runId', d.run_id::text, 'status', r.status, 'resumedAt', d.resumed_at::text, 'resumeOutcome', d.resume_outcome) order by d.attached_at)
             from project_fix_dependents d join workflow_runs r on r.id=d.run_id where d.fix_task_id=t.id) dependents
        from project_fix_tasks t join projects p on p.id=t.project_id
       where ($1='all' or t.status=$1) and ($2::text is null or p.root_uri=$2)
       order by t.status, t.last_seen_at desc limit $3`, [status, input.projectRootUri ?? null, limit])).rows;
    return rows.map(row => ({ ...row, dependents: row.dependents ?? [] }));
  });
}

export interface ResolveProjectFixResult {
  taskId: string;
  resolved: boolean;
  resumed: Array<{ runId: string; outcome: string }>;
  skipped: Array<{ runId: string; reason: string }>;
}

/** Mark a fix task resolved and resume its dependents that are still blocked or failed and not dismissed or withdrawn. */
export async function resolveProjectFixTask(input: { taskId: string; actor: string; note?: string },
  resume: (runId: string, reason: string) => Promise<string>): Promise<ResolveProjectFixResult> {
  const dependents = await withClient(async client => {
    if (!await tablesExist(client)) throw new Error("Project fix tasks are not set up yet; run `npm run migrate-storage` first.");
    await client.query("begin");
    try {
      const task = (await client.query<{ status: string }>("select status from project_fix_tasks where id=$1::uuid for update", [input.taskId])).rows[0];
      if (!task) throw new Error(`Unknown project fix task ${input.taskId}.`);
      if (task.status === "open") await client.query(
        "update project_fix_tasks set status='resolved', resolved_at=now(), resolved_by=$2, resolution_note=$3 where id=$1::uuid", [input.taskId, input.actor, input.note ?? null]);
      const rows = (await client.query<{ run_id: string; status: string; closed: boolean }>(
        `select d.run_id::text, r.status,
            exists(select 1 from action_receipts x where x.run_id=d.run_id and x.action_type in ('failed_run_dismissed','workflow_run_withdrawn')) closed
           from project_fix_dependents d join workflow_runs r on r.id=d.run_id
          where d.fix_task_id=$1::uuid and d.resumed_at is null order by d.attached_at`, [input.taskId])).rows;
      await client.query("commit");
      return rows;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
  const result: ResolveProjectFixResult = { taskId: input.taskId, resolved: true, resumed: [], skipped: [] };
  for (const dependent of dependents) {
    if (!["blocked", "failed"].includes(dependent.status) || dependent.closed) {
      result.skipped.push({ runId: dependent.run_id, reason: dependent.closed ? "dismissed or withdrawn" : `now ${dependent.status}` });
      continue;
    }
    let outcome: string;
    try {
      outcome = await resume(dependent.run_id, `Project fix task ${input.taskId} was resolved by ${input.actor}.`);
    } catch (error) {
      result.skipped.push({ runId: dependent.run_id, reason: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      continue;
    }
    await withClient(client => client.query("update project_fix_dependents set resumed_at=now(), resume_outcome=$3 where fix_task_id=$1::uuid and run_id=$2::uuid",
      [input.taskId, dependent.run_id, outcome]));
    result.resumed.push({ runId: dependent.run_id, outcome });
  }
  return result;
}
