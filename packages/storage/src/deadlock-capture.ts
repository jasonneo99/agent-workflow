/** Deadlock capture.
 *
 * When PostgreSQL aborts a transaction with SQLSTATE 40P01, one redacted JSON
 * line is appended to the deadlock log: when it happened, the code path that
 * ran the transaction, the lock cycle PostgreSQL reported (statements and lock
 * modes), the statement this session was running when it was aborted, and
 * the sessions PostgreSQL named in the cycle as seen just after. Literal
 * values, identifiers, paths and addresses are removed; placeholders such as
 * `$1` and table names stay, which is what tracing the cycle needs.
 *
 * The log is local and gitignored (`.agent-workflow/reports/deadlocks.jsonl`
 * under the runtime root, or `AGENTFLOW_DEADLOCK_LOG`). Capture never changes
 * the outcome: the original error is rethrown and capture failures are
 * ignored. */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DeadlockCapture {
  version: 1;
  capturedAt: string;
  codePath: string[];
  message: string;
  detail: string | null;
  hint: string | null;
  where: string | null;
  statements: string[];
  waits: Array<{ mode: string | null; locktype: string | null; relation: string | null; waitEvent: string | null; state: string | null; query: string | null; waitingSeconds: number | null }>;
}

const MAX_TEXT = 4_000;

export function deadlockLogPath(): string {
  if (process.env.AGENTFLOW_DEADLOCK_LOG) return process.env.AGENTFLOW_DEADLOCK_LOG;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  return path.join(root, ".agent-workflow", "reports", "deadlocks.jsonl");
}

/** Remove literal values, identifiers, paths and addresses from SQL or a PostgreSQL message. */
export function redactSql(text: string | null | undefined): string | null {
  if (text == null) return null;
  return text
    .replace(/'(?:[^']|'')*'/gu, "'?'")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "<uuid>")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, "<email>")
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@~-]+){2,}\/?/gu, "<path>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "<ip>")
    .replace(/\b[0-9a-f]{32,}\b/giu, "<hash>")
    .replace(/\b(process|transaction|relation|database|tuple|pid)\s+\d+/giu, "$1 <n>")
    .replace(/(^|[^$\w])\d{4,}\b/gu, "$1<n>")
    .slice(0, MAX_TEXT);
}

/** Statements PostgreSQL named in a deadlock detail ("Process N: <sql>"). */
export function deadlockStatements(detail: string | null | undefined): string[] {
  if (!detail) return [];
  return [...detail.matchAll(/^Process \d+: (.+)$/gmu)].map(match => redactSql(match[1]!)!).slice(0, 8);
}

/** Frames from this repository, relative to it, outermost last; node internals and dependencies are dropped. */
export function codePathFrom(stack: string | undefined): string[] {
  if (!stack) return [];
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  return stack.split("\n").slice(1)
    .map(line => line.trim().replace(/^at\s+/u, ""))
    .filter(line => !line.includes("node_modules") && !line.includes("node:") && !/deadlock-capture\.ts:/u.test(line))
    .map(line => line.replaceAll(`file://${root}/`, "").replaceAll(`${root}/`, ""))
    .map(line => line.replace(/(?:file:\/\/)?(?:\/[^\s/()]+)+\/((?:packages|apps|scripts)\/)/gu, "$1"))
    .filter(line => /(?:packages|apps|scripts)\//u.test(line))
    .slice(0, 12);
}

export type LockSnapshot = () => Promise<Array<Record<string, unknown>>>;

/** Build the redacted record for one deadlock error. */
/** Backend pids PostgreSQL named in a deadlock detail. */
export function deadlockPids(detail: string | null | undefined): number[] {
  return [...new Set([...(detail ?? "").matchAll(/\b[Pp]rocess (\d+)/gu)].map(match => Number(match[1])))].slice(0, 8);
}

export async function buildDeadlockCapture(error: { message?: string; detail?: string; hint?: string; where?: string }, stack: string | undefined,
  snapshot?: LockSnapshot, now = new Date(), abortedStatement?: string | null): Promise<DeadlockCapture> {
  let waits: DeadlockCapture["waits"] = [];
  let rows: Array<Record<string, unknown>> = [];
  try { rows = (await snapshot?.() ?? []).slice(0, 20); } catch { rows = []; }
  {
    waits = rows.map(row => ({
      mode: typeof row.mode === "string" ? row.mode : null,
      locktype: typeof row.locktype === "string" ? row.locktype : null,
      relation: typeof row.relation === "string" ? row.relation : null,
      waitEvent: typeof row.wait_event === "string" ? row.wait_event : null,
      state: typeof row.state === "string" ? row.state : null,
      query: redactSql(typeof row.query === "string" ? row.query : null),
      waitingSeconds: row.waiting_seconds == null ? null : Number(row.waiting_seconds)
    }));
  }
  const statements = [
    ...(abortedStatement ? [redactSql(abortedStatement)!] : []),
    ...deadlockStatements(error.detail),
    ...rows.filter(row => row.involved === true && typeof row.query === "string").map(row => redactSql(row.query as string)!)
  ].filter((statement, index, all) => statement && all.indexOf(statement) === index).slice(0, 8);
  return {
    version: 1,
    capturedAt: now.toISOString(),
    codePath: codePathFrom(stack),
    message: redactSql(error.message ?? "deadlock detected") ?? "deadlock detected",
    detail: redactSql(error.detail),
    hint: redactSql(error.hint),
    where: redactSql(error.where),
    statements,
    waits
  };
}

/** Sessions named in the cycle ($1 pids) and lock waits visible right after
 * the abort, from a separate connection. */
export const LOCK_SNAPSHOT_SQL = `select a.pid = any($1::int[]) involved, l.mode, l.locktype, l.relation::regclass::text relation, a.wait_event, a.state, a.query,
    extract(epoch from (clock_timestamp() - a.query_start))::int waiting_seconds
  from pg_stat_activity a left join pg_locks l on l.pid=a.pid and not l.granted
  where a.datname=current_database() and (a.pid = any($1::int[]) or l.pid is not null)
  order by a.query_start limit 20`;

export async function appendDeadlockCapture(capture: DeadlockCapture, file = deadlockLogPath()): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(capture)}\n`, { mode: 0o600 });
}

/** Captured deadlocks, newest first; a missing log means none. */
export async function readDeadlockCaptures(file = deadlockLogPath(), limit = 50): Promise<{ total: number; last24h: number; recent: DeadlockCapture[] }> {
  const text = await readFile(file, "utf8").catch(() => "");
  const all: DeadlockCapture[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { all.push(JSON.parse(line) as DeadlockCapture); } catch { /* a torn line is skipped */ }
  }
  const since = Date.now() - 24 * 3600_000;
  return { total: all.length, last24h: all.filter(item => Date.parse(item.capturedAt) >= since).length, recent: all.reverse().slice(0, limit) };
}
