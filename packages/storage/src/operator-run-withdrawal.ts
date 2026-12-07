import type { Client } from "pg";
import { withClient } from "./client.js";
import { withDeadlockRetry } from "./deadlock-retry.js";
import { acceptanceDigest } from "./acceptance.js";
import { appendActionReceipt } from "./receipt-writer.js";

export const WITHDRAW_RUN_CONFIRMATION = "Withdraw this exact run without accepting it.";
export interface WithdrawRunInput {
  projectId: string; runId: string; originatingThreadId?: string; originalTaskDigest: string;
  operatorSessionId?: string; originalOriginDigest?: string;
  owner: string; intentFence: string; actor: string; instruction: string; confirmation: string;
  expectedStatus?: 'failed'|'blocked'|'cancelled';
}

function deterministicParserRejection(error:unknown):boolean {
  return typeof error === "string" && (
    /^File patch rejected: hunk count mismatch; expected -\d+\/\+\d+, received -\d+\/\+\d+\.$/u.test(error)
    || /^File patch rejected: unsupported hunk line: .+$/u.test(error)
    || /^File patch rejected: stale preimage hash for .+; expected [a-f0-9]{64}, found [a-f0-9]{64}\.$/u.test(error)
    || /^File patch rejected: (?:context|removal) mismatch at old line \d+;/u.test(error)
  );
}

/** Reconcile only expired file-write claims that have one unambiguous parser
 * rejection before the next same-target claim and no matching write artifact.
 * This records a no-effect disposition; it never reports successful execution.
 */
async function reconcileExpiredPrewriteClaims(client:Client,runId:string):Promise<number>{
  const claims=(await client.query(`select idempotency_key,target,created_at,claim_expires_at
    from side_effect_receipts where project_id=$1::text and operation='file_write' and status in('pending','uncertain')
      and claim_expires_at<=clock_timestamp() order by idempotency_key for update`,[runId])).rows;
  let reconciled=0;
  for(const claim of claims){
    const rejection=(await client.query(`select ar.metadata,a.uri from action_receipts ar join artifacts a
      on a.run_id=ar.run_id and a.content=ar.metadata and a.kind='action_rejection'
      where ar.run_id=$1::uuid and ar.action_type='file_write_rejected' and ar.target=$2
        and ar.created_at>=$3 and ar.created_at<coalesce((select min(next.created_at) from side_effect_receipts next
          where next.project_id=$1::text and next.target=$2 and next.idempotency_key<>$4 and next.created_at>$3),$5)
      order by ar.created_at`,[runId,claim.target,claim.created_at,claim.idempotency_key,claim.claim_expires_at])).rows;
    if(rejection.length!==1||!deterministicParserRejection(rejection[0].metadata?.error))continue;
    if((await client.query(`select 1 from artifacts where run_id=$1::uuid and kind='file_write'
      and content->>'idempotencyKey'=$2 limit 1`,[runId,claim.idempotency_key])).rowCount)continue;
    const receipt={version:1,noEffect:true,reason:'deterministic-prewrite-parser-rejection',
      rejectionArtifactUri:rejection[0].uri,idempotencyKey:claim.idempotency_key,target:claim.target};
    const changed=await client.query(`update side_effect_receipts set status='rejected',receipt=$3::jsonb,claim_token=null,claim_expires_at=null
      where project_id=$1::text and idempotency_key=$2 and status in('pending','uncertain')`,[runId,claim.idempotency_key,JSON.stringify(receipt)]);
    if(changed.rowCount!==1)continue;
    await appendActionReceipt(client,{runId,agentId:'workflow-orchestrator',actionType:'expired_prewrite_reservation_reconciled',
      target:claim.idempotency_key,summary:'Expired write reservation matched one deterministic pre-write parser rejection; no write occurred.',metadata:JSON.stringify(receipt)});
    reconciled++;
  }
  return reconciled;
}

/** Close expired command claims whose worker lost its lease mid-command, but
 * only when all four hold: (1) the run recorded a lease-expiry requeue after the
 * claim began and before it expired; (2) no output was ever recorded for the
 * claim; (3) the command is a verification command declared in the run's policy
 * snapshot; (4) a later claim for the same command in this run completed. The
 * disposition is "abandoned, outcome unknown, superseded"; it never reports
 * that the command succeeded or had no effect. Only withdrawal accepts it.
 */
async function reconcileAbandonedCommandClaims(client:Client,runId:string):Promise<number>{
  const expired=(await client.query(`select idempotency_key from side_effect_receipts
    where project_id=$1::text and operation='local_command' and status in('pending','uncertain') and claim_expires_at<=clock_timestamp() limit 1`,[runId])).rowCount;
  if(!expired)return 0;
  const claims=(await client.query(`select c.idempotency_key,c.target,c.created_at,
      (select l.idempotency_key from side_effect_receipts l where l.project_id=c.project_id and l.operation='local_command'
        and l.target=c.target and l.status='completed' and l.created_at>c.created_at order by l.created_at limit 1) superseded_by,
      (select min(r.created_at) from action_receipts r where r.run_id=$1::text::uuid
        and r.action_type in('expired_worker_lease_requeued','stage_requeued')
        and r.created_at>c.created_at and r.created_at<c.claim_expires_at) lease_expired_at
    from side_effect_receipts c join workflow_runs wr on wr.id=$1::text::uuid
    where c.project_id=$1::text and c.operation='local_command' and c.status in('pending','uncertain')
      and c.claim_expires_at<=clock_timestamp() and c.receipt='{}'::jsonb
      and (jsonb_path_exists(wr.policy_snapshot,'lax $.execution.environments.profiles.*.verification[*].commands[*] ? (@ == $t)',jsonb_build_object('t',c.target))
        or jsonb_path_exists(wr.policy_snapshot,'lax $.actions.verification_recipes[*].commands[*] ? (@ == $t)',jsonb_build_object('t',c.target)))
      and not exists(select 1 from artifacts a where a.run_id=$1::text::uuid and a.uri='db://workflow_runs/'||$1::text||'/command_output/'||c.idempotency_key)
    order by c.idempotency_key for update of c`,[runId])).rows;
  let reconciled=0;
  for(const claim of claims){
    if(!claim.superseded_by||!claim.lease_expired_at)continue;
    const receipt={version:1,disposition:'abandoned',outcomeKnown:false,reason:'expired-lease-abandoned-verification-command',
      idempotencyKey:claim.idempotency_key,target:claim.target,leaseExpiredAt:claim.lease_expired_at,supersededBy:claim.superseded_by};
    const changed=await client.query(`update side_effect_receipts set status='abandoned',receipt=$3::jsonb,claim_token=null,claim_expires_at=null
      where project_id=$1::text and idempotency_key=$2 and status in('pending','uncertain')`,[runId,claim.idempotency_key,JSON.stringify(receipt)]);
    if(changed.rowCount!==1)continue;
    await appendActionReceipt(client,{runId,agentId:'workflow-orchestrator',actionType:'expired_command_claim_abandoned',
      target:claim.idempotency_key,summary:'Expired verification command claim: its worker lease expired before any output was recorded and a later run of the same command completed. Outcome unknown; superseded.',
      metadata:JSON.stringify(receipt)});
    reconciled++;
  }
  return reconciled;
}

/** Direct human withdrawal is distinct from archiving a successfully replaced
 * contract. It grants no recovery/acceptance authority and never erases history.
 */
export async function withdrawUnacceptedRunOnClient(client: Client, input: WithdrawRunInput): Promise<string> {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
  if (![input.projectId,input.runId].every(id => uuid.test(id))
    || !/^[a-f0-9]{64}$/u.test(input.originalTaskDigest) || !input.actor.trim() || !input.instruction.trim()
    || (input.expectedStatus!==undefined&&!['failed','blocked','cancelled'].includes(input.expectedStatus))
    || input.confirmation !== WITHDRAW_RUN_CONFIRMATION) throw Error("Exact direct-human run withdrawal required.");
  await client.query("select pg_advisory_xact_lock(hashtext('agentflow:queue-coordinator'))");
  const run = (await client.query(`select id::text,project_id::text,task,status,evaluation_metadata,
    to_jsonb(wr)->>'requester' as requester,to_jsonb(wr)->>'requester_channel' as "requesterChannel"
    from workflow_runs wr where id=$1::uuid and project_id=$2::uuid for update`, [input.runId,input.projectId])).rows[0];
  const originalRunOrigin = {requester:run?.requester??null,requesterChannel:run?.requesterChannel??null,
    evaluationMetadata:run?.evaluation_metadata??null};
  const chatOrigin=run?.evaluation_metadata?.codexThreadId;
  const chatBound=typeof chatOrigin==='string'&&uuid.test(chatOrigin)&&input.originatingThreadId===chatOrigin
    &&input.operatorSessionId===undefined&&input.originalOriginDigest===undefined;
  // An operator may withdraw a CLI/scheduled run without inventing a source
  // chat. Bind its actual origin snapshot separately from the operator session.
  const operatorBound=chatOrigin==null&&input.originatingThreadId===undefined
    &&uuid.test(input.operatorSessionId??'')&&input.originalOriginDigest===acceptanceDigest(originalRunOrigin);
  if (!run || !["blocked","failed","cancelled"].includes(run.status)
    || (input.expectedStatus!==undefined&&run.status!==input.expectedStatus)
    || !(chatBound||operatorBound)
    || acceptanceDigest(run.task) !== input.originalTaskDigest || run.evaluation_metadata?.acceptance === "accepted") {
    throw Error("Withdrawal requires the exact unaccepted terminal run and its unchanged source origin.");
  }
  if (!(await client.query(`select 1 from work_intents where project_id=$1 and owner=$2 and fencing_token=$3::bigint
    and expires_at>clock_timestamp() and file_scopes=$4::jsonb for update`,
  [input.projectId,input.owner,input.intentFence,JSON.stringify([`runtime/withdrawals/${input.runId}`])])).rowCount) throw Error("Fresh exact withdrawal intent required.");
  const reconciledPrewriteClaims=await reconcileExpiredPrewriteClaims(client,input.runId);
  const abandonedCommandClaims=await reconcileAbandonedCommandClaims(client,input.runId);
  const unresolved = await client.query(`select 1 where
    exists(select 1 from workflow_tasks where run_id=$1::uuid and status in('queued','leased','running'))
    or exists(select 1 from action_approvals where run_id=$1::uuid and status in('pending','approved','executing','failed'))
    or exists(select 1 from queue_coordinator_assignments where (source_run_id=$1::uuid or child_run_id=$1::uuid) and state in('reserved','running'))
    or exists(select 1 from queue_coordinator_assignments q left join workflow_runs child on child.id=q.child_run_id
      where (q.source_run_id=$1::uuid or q.child_run_id=$1::uuid) and q.state='uncertain' and (
        q.child_run_id is null or child.status not in('blocked','failed','cancelled','completed')
        or exists(select 1 from workflow_tasks where run_id=q.child_run_id and status in('queued','leased','running'))
        or exists(select 1 from action_approvals where run_id=q.child_run_id and status in('pending','approved','executing','failed'))))
    or exists(select 1 from side_effect_receipts where project_id=$1::text and status not in('completed','rejected','abandoned'))`, [input.runId]);
  if (unresolved.rowCount) {
    throw Error("Stop or reconcile active work and unresolved effects before withdrawing this run.");
  }
  // A terminal child can leave its coordinator reservation uncertain when the
  // process exits after cancellation. The exact human withdrawal is allowed to
  // close only that quiescent reservation; it does not accept or replay either
  // run and does not change their terminal statuses.
  // Lock the assignment rows in id order before changing them, so this path
  // and the recovery lane always take multi-row locks in the same order.
  await client.query(`select id from queue_coordinator_assignments
    where (source_run_id=$1::uuid or child_run_id=$1::uuid) and state='uncertain' order by id for update`,[input.runId]);
  await client.query(`update queue_coordinator_assignments set state='held'
    where (source_run_id=$1::uuid or child_run_id=$1::uuid) and state='uncertain'`,[input.runId]);
  const uri = `db://workflow_runs/${input.runId}/operator_withdrawal`;
  const existing = (await client.query("select content from artifacts where run_id=$1::uuid and uri=$2 and kind='operator_run_withdrawal'", [input.runId,uri])).rows[0];
  if (existing) {
    if(existing.content.originalTaskDigest!==input.originalTaskDigest
      ||(chatBound?existing.content.originatingThreadId!==input.originatingThreadId
        :existing.content.originalOriginDigest!==input.originalOriginDigest)) {
      throw Error("A prior withdrawal is bound to a different task or source origin.");
    }
    return uri;
  }
  const content = { version:1,authority:"direct-human",disposition:"withdrawn-unaccepted",viewOnly:true,
    originalAcceptanceChanged:false,executionAuthorityGranted:false,runId:input.runId,projectId:input.projectId,
    originatingThreadId:chatBound?input.originatingThreadId:null,
    ...(operatorBound?{operatorSessionId:input.operatorSessionId,originalOriginDigest:input.originalOriginDigest,originalRunOrigin}:{}),
    originalTask:run.task,originalTaskDigest:input.originalTaskDigest,
    historicalStatus:run.status,coordinatorUncertaintyClosed:true,reconciledPrewriteClaims,abandonedCommandClaims,actor:input.actor,instruction:input.instruction };
  await client.query("insert into artifacts(run_id,kind,uri,content) values($1::uuid,'operator_run_withdrawal',$2,$3::jsonb)", [input.runId,uri,JSON.stringify(content)]);
  await appendActionReceipt(client, { runId:input.runId,agentId:"workflow-orchestrator",actionType:"workflow_run_withdrawn",target:input.runId,
    summary:"Direct human withdrew this exact unsuccessful run. History is retained; no acceptance, replay or replacement authority is inferred.",metadata:JSON.stringify(content) });
  return uri;
}

// The whole transaction is retried once if PostgreSQL aborts it as a deadlock
// victim; the aborted attempt has already rolled back.
export const withdrawUnacceptedRun = (input: WithdrawRunInput) => withDeadlockRetry(() => withClient(async client => {
  await client.query("begin");
  try { const uri = await withdrawUnacceptedRunOnClient(client,input); await client.query("commit"); return uri; }
  catch (error) { await client.query("rollback"); throw error; }
}));

/** The CLI operator's direct-human withdrawal, with the same checks as the
 * dashboard's "withdraw-unaccepted" queue action: it binds the run's exact
 * task and source origin, holds a fresh exact withdrawal intent for the call,
 * and records a view-only withdrawal. History, statuses and acceptance are
 * unchanged; no replay, recovery or execution authority is granted. This is
 * also the authorized way to close Partner-managed coordinator runs, which
 * refuse generic dismissal. */
export async function withdrawRunAsOperator(input: { runId: string; actor: string; instruction: string }): Promise<string> {
  const { acquireWorkIntent, releaseWorkIntent } = await import("./reliability.js");
  const { randomUUID } = await import("node:crypto");
  const row = await withClient(async client => (await client.query<{ projectId: string; task: string; status: string;
    evaluationMetadata: Record<string, unknown> | null; requester: string | null; requesterChannel: string | null }>(
    `select project_id::text as "projectId", task, status, evaluation_metadata as "evaluationMetadata", requester, requester_channel as "requesterChannel"
       from workflow_runs where id=$1::uuid`, [input.runId])).rows[0]);
  if (!row) throw Error(`Unknown workflow run: ${input.runId}`);
  const owner = `cli-withdrawal:${input.runId}`;
  const intent = await acquireWorkIntent({ projectId: row.projectId, owner, objective: `Withdraw exact unaccepted run ${input.runId} from active views`,
    fileScopes: [`runtime/withdrawals/${input.runId}`], ttlSeconds: 120 });
  try {
    const thread = row.evaluationMetadata?.codexThreadId;
    const originBinding = typeof thread === "string" && thread ? { originatingThreadId: thread }
      : { operatorSessionId: randomUUID(), originalOriginDigest: acceptanceDigest({ requester: row.requester, requesterChannel: row.requesterChannel, evaluationMetadata: row.evaluationMetadata }) };
    return await withdrawUnacceptedRun({ projectId: row.projectId, runId: input.runId, ...originBinding,
      expectedStatus: row.status as "failed" | "blocked" | "cancelled", originalTaskDigest: acceptanceDigest(row.task), owner, intentFence: intent.fencingToken,
      actor: input.actor, instruction: input.instruction, confirmation: WITHDRAW_RUN_CONFIRMATION });
  } finally {
    await releaseWorkIntent({ projectId: row.projectId, owner, fencingToken: intent.fencingToken });
  }
}
