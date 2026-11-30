import { withClient } from "./client.js";
import { appendActionReceipt } from "./receipt-writer.js";

/** One "fix the test suite" item per project and failure set.
 *
 * Items whose verification fails only on tests that already failed before
 * their change flag the project instead of each blocking on their own. The
 * flag is a receipt for the owner to act on; it never queues or starts work.
 * Returns true when this call created the project's item. */
export async function recordProjectTestSuiteRepairNeeded(input: {
  runId: string; agentId: string; command: string; fingerprint: string; failures: string[];
}): Promise<boolean> {
  return withClient(async client => {
    await client.query("begin");
    try {
      const project = (await client.query<{ project_id: string }>("select project_id from workflow_runs where id=$1::uuid", [input.runId])).rows[0];
      if (!project) { await client.query("rollback"); return false; }
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`project-test-suite:${project.project_id}:${input.fingerprint}`]);
      const existing = await client.query(
        `select 1 from action_receipts r join workflow_runs w on w.id=r.run_id
          where w.project_id=$1 and r.action_type='project_test_suite_repair_needed' and r.target=$2 limit 1`,
        [project.project_id, input.fingerprint]);
      if (existing.rowCount) { await client.query("commit"); return false; }
      const failures = [...input.failures].sort();
      await appendActionReceipt(client, { runId: input.runId, agentId: input.agentId, actionType: "project_test_suite_repair_needed", target: input.fingerprint,
        summary: `Fix the test suite: \`${input.command}\` has ${failures.length} failing test(s) that already failed before any queued change.`,
        metadata: JSON.stringify({ level: "project", command: input.command, fingerprint: input.fingerprint, failures: failures.slice(0, 100), failureCount: failures.length }) });
      await client.query("commit");
      return true;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}
