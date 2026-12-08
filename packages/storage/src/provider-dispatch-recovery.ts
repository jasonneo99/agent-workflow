import {withClient} from './client.js';
import type {Client} from 'pg';

/** Recovery creates fresh effects, so inspect the whole same-project source
 * lineage, including legacy replays. This check can only inhibit recovery. */
export async function assertProviderDispatchRecoveryAllowed(client:Pick<Client,'query'>,runId:string):Promise<void> {
 const result=(await client.query<{pending:boolean;truncated:boolean}>(`
  with recursive lineage as (
    select id,project_id,coalesce(evaluation_metadata,'{}'::jsonb) metadata from workflow_runs where id=$1::uuid
    union
    select parent.id,parent.project_id,coalesce(parent.evaluation_metadata,'{}'::jsonb)
    from lineage child join workflow_runs parent on parent.project_id=child.project_id and parent.id::text in (
      child.metadata->>'replayOfRunId',child.metadata->>'sourceRunId',child.metadata->>'repairOriginRunId',child.metadata->>'parentRunId')
  ), bounded as materialized (select * from lineage limit 1001)
  select (select count(*)>=1001 from bounded) truncated,
    exists(select 1 from bounded l join action_receipts start on start.run_id=l.id
      where start.action_type='provider_dispatch_observation' and start.metadata->>'phase'='dispatching'
      and not exists(select 1 from action_receipts finish
        where finish.run_id=start.run_id and finish.action_type=start.action_type
          and finish.metadata->>'invocationId'=start.metadata->>'invocationId'
          and finish.metadata->>'stageId' is not distinct from start.metadata->>'stageId'
          and finish.metadata->>'providerId' is not distinct from start.metadata->>'providerId'
          and finish.metadata->>'fencingToken' is not distinct from start.metadata->>'fencingToken'
          and finish.metadata->>'phase' in ('completed','failed'))) pending`,[runId])).rows[0];
 if(!result||typeof result.pending!=='boolean'||typeof result.truncated!=='boolean'||result.truncated)
  throw new Error('Provider dispatch recovery history is unavailable or exceeds the bounded audit; reconcile it before recovery.');
 if(result.pending)throw new Error('Recovery is held by an unresolved provider dispatch in its source history; reconcile its effects before replay or resume.');
}

/** A start receipt is not proof that the provider was never called. Only a
 * matching durable outcome closes it; missing legacy fences remain uncertain. */
export async function unresolvedProviderDispatches(input:{runId:string;stageId:string;fencingToken:string}):Promise<string[]> {
 return withClient(async client=>(await client.query<{invocationId:string}>(`
  select coalesce(start.metadata->>'invocationId','missing-invocation-id') as "invocationId"
  from action_receipts start
  where start.run_id=$1::uuid and start.action_type='provider_dispatch_observation'
    and coalesce(start.metadata->>'stageId',$2)=$2
    and start.metadata->>'phase'='dispatching'
    and start.metadata->>'fencingToken' is distinct from $3::text
    and not exists (
      select 1 from action_receipts finish
      where finish.run_id=start.run_id and finish.action_type=start.action_type
        and finish.metadata->>'invocationId'=start.metadata->>'invocationId'
        and finish.metadata->>'stageId' is not distinct from start.metadata->>'stageId'
        and finish.metadata->>'providerId' is not distinct from start.metadata->>'providerId'
        and finish.metadata->>'fencingToken' is not distinct from start.metadata->>'fencingToken'
        and finish.metadata->>'phase' in ('completed','failed')
    ) limit 100`,[input.runId,input.stageId,input.fencingToken])).rows.map(row=>row.invocationId));
}
