import pg from "pg";

import { appendDeadlockCapture, buildDeadlockCapture, deadlockPids, LOCK_SNAPSHOT_SQL } from "./deadlock-capture.js";
import { isDeadlockError } from "./deadlock-retry.js";

const { Pool } = pg;
const pools = new Map<string, pg.Pool>();

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? "postgres://agentflow:agentflow@localhost:15432/agentflow";
}

export async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const connectionString = databaseUrl();
  let pool = pools.get(connectionString);
  if (!pool) {
    pool = new Pool({
      connectionString,
      max: boundedPoolSize(process.env.AGENTFLOW_DATABASE_POOL_MAX),
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      allowExitOnIdle: true
    });
    pool.on("error", () => {
      if (pools.get(connectionString) === pool) pools.delete(connectionString);
    });
    pools.set(connectionString, pool);
  }
  const client = await pool.connect();
  // Remember which statement PostgreSQL aborted for a deadlock, for capture.
  let abortedStatement: string | null = null;
  const query = client.query;
  client.query = function (this: unknown, ...args: unknown[]) {
    const result = (query as (...values: unknown[]) => unknown).apply(client, args);
    if (result && typeof (result as Promise<unknown>).catch === "function") (result as Promise<unknown>).catch((error: unknown) => {
      if (isDeadlockError(error)) abortedStatement = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | null)?.text ?? null;
    });
    return result;
  } as typeof client.query;
  try {
    return await fn(client as unknown as pg.Client);
  } catch (error) {
    if (isDeadlockError(error)) await captureDeadlock(error, new Error("deadlock capture").stack, pool, abortedStatement);
    throw error;
  } finally {
    client.query = query;
    client.release();
  }
}

/** Append a redacted deadlock record (see deadlock-capture.ts). Never throws
 * and never waits more than two seconds for the lock snapshot. */
async function captureDeadlock(error: unknown, stack: string | undefined, pool: pg.Pool, abortedStatement: string | null): Promise<void> {
  try {
    const details = error as { message?: string; detail?: string; hint?: string; where?: string };
    const snapshot = () => Promise.race([
      pool.query(LOCK_SNAPSHOT_SQL, [deadlockPids(details.detail)]).then(result => result.rows as Array<Record<string, unknown>>),
      new Promise<Array<Record<string, unknown>>>(resolve => { setTimeout(() => resolve([]), 2000).unref(); })
    ]);
    await appendDeadlockCapture(await buildDeadlockCapture(details, stack, snapshot, new Date(), abortedStatement));
  } catch {
    // Capture is diagnostic only; the original error is rethrown unchanged.
  }
}

export function boundedPoolSize(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, 20)) : 10;
}
