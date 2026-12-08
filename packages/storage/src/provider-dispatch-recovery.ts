import {withClient} from './client.js';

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
