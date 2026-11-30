import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("every worker batch the dashboard starts uses the supervised worker's provider readiness gate", () => {
  const source = readFileSync(new URL("./commands/daemon.ts", import.meta.url), "utf8");
  const calls = source.split("\n").filter(line => line.includes("runWorkerOnce(") && line.includes('normalizeWorkerId("dashboard")'));
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /\.\.\.\(await dashboardWorkerProviderOptions\(\)\)/u);
  const supervised = source.split("\n").filter(line => line.includes("runWorkerOnce(limit,"));
  assert.ok(supervised.every(line => line.includes("providerIds: capabilities.ready")));
});
