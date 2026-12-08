import {createHash} from 'node:crypto';
import {withClient} from './client.js';
import {estimateTokens} from './memory-graph.js';
import {setMemoryWriteFence} from './memory-graph-store.js';

function textAtPointer(source:unknown,pointer:string):string {
 if(pointer.length>512||(pointer!==''&&!pointer.startsWith('/'))||/~(?:[^01]|$)/u.test(pointer))throw new Error('Invalid correction source pointer');
 let value=source;
 for(const encoded of pointer===''?[]:pointer.slice(1).split('/')){
  const key=encoded.replace(/~1/gu,'/').replace(/~0/gu,'~');
  if(['__proto__','prototype','constructor'].includes(key)||!value||typeof value!=='object'||!Object.hasOwn(value,key))throw new Error('Correction source field is unavailable');
  value=(value as Record<string,unknown>)[key];
 }
 if(typeof value!=='string'||!value.trim()||Buffer.byteLength(value,'utf8')>20_000)throw new Error('Correction source must be a bounded non-empty text field');
 return value;
}

/** Extract correction text from a verified receipt, not new replacement prose.
 * Receipt integrity is neither a truth decision nor an authority grant.
 * Caller authorization stays outside this storage API, as with graph writes. */
export async function correctMemoryFromReceipt(input:{projectId:string;nodeId:string;sourceRunId:string;receiptHash:string;jsonPointer:string;expectedMemoryGeneration?:string}):Promise<{nodeId:string;authority:'none';idempotent:boolean}> {
 if(!input||(['projectId','nodeId','sourceRunId','receiptHash','jsonPointer'] as const).some(key=>typeof input[key]!=='string'))throw new Error('Invalid memory correction source identity');
 if(input.expectedMemoryGeneration!==undefined&&(typeof input.expectedMemoryGeneration!=='string'||!/^(?:0|[1-9][0-9]*)$/u.test(input.expectedMemoryGeneration)))throw new Error('Invalid memory correction generation');
 if(!input.projectId||input.projectId.length>4096||!input.nodeId||input.nodeId.length>512||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(input.sourceRunId)||!/^[a-f0-9]{64}$/u.test(input.receiptHash))throw new Error('Invalid memory correction source identity');
 return withClient(async client=>{
  await client.query('begin isolation level repeatable read');
  try{
   await client.query('insert into memory_graph_epochs(project_id) values($1) on conflict(project_id) do nothing',[input.projectId]);
   const generation=String((await client.query('select generation::text from memory_graph_epochs where project_id=$1 for update',[input.projectId])).rows[0].generation);
   if(generation!==(input.expectedMemoryGeneration??'0'))throw new Error('Stale memory correction crosses a deletion boundary; load a fresh snapshot before requesting a correction');
   await setMemoryWriteFence(client,input.projectId,generation);
   const source=(await client.query(`select receipt.summary,receipt.metadata from action_receipts receipt
    join workflow_runs run on run.id=receipt.run_id join projects project on project.id=run.project_id
    where receipt.run_id=$1::uuid and receipt.receipt_hash=$2 and (project.root_uri=$3 or project.id::text=$3)`,[input.sourceRunId,input.receiptHash,input.projectId])).rows[0];
   if(!source)throw new Error('Correction source receipt is unavailable in this project');
   const {verifyRunReceiptChainOnClient}=await import('./postgres.js');
   if(!(await verifyRunReceiptChainOnClient(client,input.sourceRunId)).valid)throw new Error('Correction source receipt chain is invalid');
   const body=textAtPointer(source,input.jsonPointer);
   const original=(await client.query('select node_type from memory_nodes where project_id=$1 and node_id=$2 for update',[input.projectId,input.nodeId])).rows[0];
   if(!original||!['evidence','artifact','decision','result'].includes(original.node_type))throw new Error('Correction target is unavailable or is not a correctable memory fact');
   const nodeId='correction:'+createHash('sha256').update(JSON.stringify([generation,input.nodeId,input.sourceRunId,input.receiptHash,input.jsonPointer])).digest('hex');
   const metadata={source:'receipt-correction',sourceRunId:input.sourceRunId,sourceReceiptHash:input.receiptHash,sourceJsonPointer:input.jsonPointer,correctedNodeId:input.nodeId,memoryGeneration:generation,authority:'none'};
   const existing=(await client.query('select body,metadata from memory_nodes where project_id=$1 and node_id=$2',[input.projectId,nodeId])).rows[0];
   const edges=(await client.query("select from_node from memory_edges where project_id=$1 and to_node=$2 and edge_type='supersedes'",[input.projectId,input.nodeId])).rows;
   if(existing){
    if(existing.body!==body||Object.entries(metadata).some(([key,value])=>existing.metadata?.[key]!==value)||!edges.some(edge=>edge.from_node===nodeId))throw new Error('Correction identity conflicts with stored memory');
    await client.query('commit');return {nodeId,authority:'none',idempotent:true};
   }
   if(edges.length)throw new Error('Memory fact has already been corrected; target the current correction instead');
   await client.query(`insert into memory_nodes(project_id,node_id,node_type,title,body,token_estimate,metadata)
    values($1,$2,$3,'Source-backed correction',$4,$5,$6::jsonb)`,[input.projectId,nodeId,original.node_type,body,estimateTokens('Source-backed correction\n'+body),JSON.stringify(metadata)]);
   await client.query(`insert into memory_edges(project_id,from_node,to_node,edge_type,cost)
    select project_id,from_node,$3,edge_type,cost from memory_edges where project_id=$1 and to_node=$2 and edge_type<>'supersedes'
    on conflict(project_id,from_node,to_node,edge_type) do nothing`,[input.projectId,input.nodeId,nodeId]);
   await client.query(`insert into memory_edges(project_id,from_node,to_node,edge_type,cost)
    select project_id,$3,to_node,edge_type,cost from memory_edges where project_id=$1 and from_node=$2 and edge_type<>'supersedes'
    on conflict(project_id,from_node,to_node,edge_type) do nothing`,[input.projectId,input.nodeId,nodeId]);
   await client.query("insert into memory_edges(project_id,from_node,to_node,edge_type,cost) values($1,$2,$3,'supersedes',1)",[input.projectId,nodeId,input.nodeId]);
   await client.query('commit');return {nodeId,authority:'none',idempotent:false};
  }catch(error){await client.query('rollback');throw error;}
 });
}
