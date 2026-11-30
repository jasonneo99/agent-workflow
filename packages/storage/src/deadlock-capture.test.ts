import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { withClient } from "./client.js";
import { buildDeadlockCapture, codePathFrom, deadlockPids, deadlockStatements, readDeadlockCaptures, redactSql } from "./deadlock-capture.js";
import { isDeadlockError } from "./deadlock-retry.js";

test("deadlock text is redacted but keeps statements, placeholders and lock modes", async () => {
  const address = ["worker", "example.invalid"].join("@");
  const detail = "Process 41234 waits for ShareLock on transaction 99812; blocked by process 41235.\n"
    + "Process 41235 waits for ShareLock on transaction 99811; blocked by process 41234.\n"
    + "Process 41234: update workflow_tasks set status='queued' where id='0b6c3c55-1d0e-4c1b-9b7a-2f1f9d1e7a10' and run_id=$1\n"
    + `Process 41235: update workflow_runs set lease_owner='${address}' where root_uri='/opt/synthetic/app'`;
  assert.deepEqual(deadlockStatements(detail), [
    "update workflow_tasks set status='?' where id='?' and run_id=$1",
    "update workflow_runs set lease_owner='?' where root_uri='?'"
  ]);
  const redacted = redactSql(detail)!;
  assert.match(redacted, /Process <n> waits for ShareLock on transaction <n>; blocked by process <n>/u);
  assert.doesNotMatch(redacted, /41234|99812|0b6c3c55|example\.invalid|\/opt\/synthetic/u);
  assert.equal(redactSql("select * from x where a = $12 and path = /opt/a/b and ip = 10.1.2.3"), "select * from x where a = $12 and path = <path> and ip = <ip>");
  const capture = await buildDeadlockCapture({ message: "deadlock detected", detail }, "Error\n    at withClient (file:///x/packages/storage/src/client.ts:30:9)\n    at async reconcile (/x/packages/storage/src/postgres.ts:860:3)\n    at node:internal/process:1:1",
    async () => [{ mode: "ShareLock", locktype: "transactionid", relation: null, wait_event: "transactionid", state: "active", query: "update t set a='secret' where id=1234567", waiting_seconds: "2" }],
    new Date("2026-11-30T12:00:00Z"));
  assert.equal(capture.capturedAt, "2026-11-30T12:00:00.000Z");
  assert.deepEqual(capture.codePath, ["withClient (packages/storage/src/client.ts:30:9)", "async reconcile (packages/storage/src/postgres.ts:860:3)"]);
  assert.deepEqual(capture.waits, [{ mode: "ShareLock", locktype: "transactionid", relation: null, waitEvent: "transactionid", state: "active", query: "update t set a='?' where id=<n>", waitingSeconds: 2 }]);
  assert.deepEqual(codePathFrom(undefined), []);
  assert.deepEqual(deadlockPids(detail), [41234, 41235]);
  const withAborted = await buildDeadlockCapture({ message: "deadlock detected", detail: "Process 7 waits for ShareLock; blocked by process 8." }, undefined,
    async () => [{ involved: true, query: "update a set b=$1 where id=$2" }, { involved: false, query: "select 1" }], new Date(), "update a set b=$1 where c='x'");
  assert.deepEqual(withAborted.statements, ["update a set b=$1 where c='?'", "update a set b=$1 where id=$2"]);
});

test("a real deadlock is captured to the log with its statements and code path", async t => {
  await withClient(async c => assert.match((await c.query("select current_database() name")).rows[0].name, /^agentflow_suite_test_[a-f0-9]{32}$/u));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "deadlock-capture-"));
  const log = path.join(dir, "deadlocks.jsonl");
  const previous = process.env.AGENTFLOW_DEADLOCK_LOG;
  process.env.AGENTFLOW_DEADLOCK_LOG = log;
  const table = `deadlock_probe_${randomUUID().replace(/-/gu, "")}`;
  await withClient(c => c.query(`create table ${table}(id int primary key, v int); insert into ${table} values (1,0),(2,0)`));
  t.after(async () => {
    process.env.AGENTFLOW_DEADLOCK_LOG = previous;
    if (previous === undefined) delete process.env.AGENTFLOW_DEADLOCK_LOG;
    await withClient(c => c.query(`drop table if exists ${table}`));
    await fs.rm(dir, { recursive: true, force: true });
  });

  let release!: () => void;
  const bothLocked = new Promise<void>(resolve => { let n = 0; release = () => { n += 1; if (n === 2) resolve(); }; });
  const side = (first: number, second: number) => withClient(async c => {
    await c.query("begin");
    try {
      await c.query("set local deadlock_timeout = '100ms'");
      await c.query(`update ${table} set v=v+1 where id=$1`, [first]);
      release();
      await bothLocked;
      await c.query(`update ${table} set v=v+1 where id=$1`, [second]);
      await c.query("commit");
    } catch (error) {
      await c.query("rollback");
      throw error;
    }
  });
  const outcomes = await Promise.allSettled([side(1, 2), side(2, 1)]);
  const failures = outcomes.filter(outcome => outcome.status === "rejected") as PromiseRejectedResult[];
  assert.equal(failures.length, 1, "PostgreSQL aborts exactly one side");
  assert.ok(isDeadlockError(failures[0]!.reason));

  const captured = await readDeadlockCaptures(log);
  assert.equal(captured.total, 1);
  assert.equal(captured.last24h, 1);
  const [record] = captured.recent;
  assert.equal(record!.version, 1);
  // PostgreSQL sends cycle statements only to its server log, so the aborted
  // statement comes from this session and the other from the session snapshot.
  assert.equal(record!.statements[0], `update ${table} set v=v+1 where id=$1`, JSON.stringify(record!.statements));
  assert.match(record!.detail ?? "", /^Process <n> waits for ShareLock on transaction <n>; blocked by process <n>/u);
  assert.ok(record!.codePath.some(frame => frame.includes("packages/storage/src/deadlock-capture.test.ts")), JSON.stringify(record!.codePath));
  assert.ok(record!.codePath.every(frame => !/\(\/|file:/u.test(frame)), "frames are repository-relative");
});
