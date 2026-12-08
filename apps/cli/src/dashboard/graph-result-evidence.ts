import type { Client } from "pg";
import { withClient } from "../../../../packages/storage/src/client.js";
import { verifyIndependentAcceptanceReviewOnClient } from "../../../../packages/storage/src/independent-acceptance-review.js";

export type GraphResultEvidence = {
  runId: string;
  state: "verified" | "unverified" | "unavailable";
  checkedAt?: string;
  reviewRunId?: string;
};

/** An explicit observation only; never writes acceptance or changes run status. */
export async function checkGraphResultEvidenceOnClient(
  client: Client, runIds: string[],
  verify = verifyIndependentAcceptanceReviewOnClient
): Promise<GraphResultEvidence[]> {
  const ids = [...new Set(runIds)];
  const results = new Map<string, GraphResultEvidence>(ids.map(runId => [runId, {runId,state:"unverified"}]));
  if (!ids.length) return [];
  // Six rows detect the five-review budget boundary. Everything not checked
  // stays unverified, including legacy completion claims and absent evidence.
  const candidates = await client.query<{runId:string;reviewRunId:string;uri:string}>(
    `select a.run_id::text as "runId", r.id::text as "reviewRunId", a.uri
     from artifacts a join workflow_runs r on r.id::text=a.content->>'reviewRunId'
     where a.run_id=any($1::uuid[]) and a.kind='independent_acceptance_review_authorization'
       and r.status='completed' order by a.created_at desc,a.id desc limit 6`, [ids]);
  for (const row of candidates.rows.slice(0,5)) {
    if (!results.has(row.runId) || results.get(row.runId)?.state === "verified") continue;
    const accepted = await verify(client, {sourceRunId:row.runId,reviewRunId:row.reviewRunId,authorizationArtifactUri:row.uri});
    results.set(row.runId, {runId:row.runId,state:accepted?"verified":"unverified",checkedAt:new Date().toISOString(),reviewRunId:row.reviewRunId});
  }
  return [...results.values()];
}

export async function loadGraphResultEvidence(runIds: string[], explicitlyRequested = false): Promise<GraphResultEvidence[]> {
  const ids = [...new Set(runIds)];
  if (!explicitlyRequested || !ids.length) return ids.map(runId=>({runId,state:"unverified"}));
  try {
    return await withClient(async client => {
      await client.query("begin isolation level repeatable read");
      try {
        await client.query("set local lock_timeout='500ms'");
        await client.query("set local statement_timeout='10s'");
        return await checkGraphResultEvidenceOnClient(client,ids);
      } finally { await client.query("rollback"); }
    });
  } catch { return ids.map(runId=>({runId,state:"unavailable"})); }
}
