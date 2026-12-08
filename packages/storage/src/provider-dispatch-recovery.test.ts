import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {databaseUrl,withClient} from './client.js';
import {createWorkflowRun,seedRegistry,claimNextWorkflowTask,startWorkflowTask,recordRunAction,requeueExpiredWorkflowTaskLeases} from './postgres.js';
import {loadAgentRecords} from '../../agent-registry/src/loaders.js';
import {projectConfigSchema,workflowSchema} from '../../agent-registry/src/schemas.js';
import {canonicalJsonHash} from '../../policy-engine/src/index.js';
import {runWorkerOnce} from '../../workflow-engine/src/executor.js';
import {unresolvedProviderDispatches,assertProviderDispatchRecoveryAllowed} from './provider-dispatch-recovery.js';
import {assertGenericRunRecoveryAllowed} from './managed-run-recovery.js';
import {replayWorkflowRun} from './postgres.js';

test('restart holds an unresolved dispatch before a second call without quarantining its provider',async()=>{
 assert.match(new URL(databaseUrl()).pathname,/^\/agentflow_suite_test_[a-f0-9]{32}$/u);
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'synthetic-dispatch-recovery-')));
 const env={HOME:root,XDG_CONFIG_HOME:root,DEFAULT_MODEL_PROVIDER:'mock',AGENTFLOW_FLEET_USAGE_DIRECT:'false',AGENTFLOW_PROVIDER_CIRCUIT_STATE:path.join(root,'circuits.json'),AGENTFLOW_EGRESS_LOG_DIR:path.join(root,'egress')};
 const previous=new Map(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 try{
  const project=projectConfigSchema.parse({project:{name:'Synthetic dispatch '+randomUUID()}});
  const workflow=workflowSchema.parse({id:'synthetic-dispatch-'+randomUUID(),name:'Synthetic dispatch',description:'Synthetic read-only recovery',lead:'task-triager',execution:{kind:'read-only'},stages:[{id:'verify',agent:'task-triager',goal:'Synthetic',output:'evidence'}]});
  await seedRegistry(await loadAgentRecords(process.cwd()),[{path:'synthetic/workflow',value:workflow}]);
  await fs.mkdir(path.join(root,'.agent-workflow'));await fs.writeFile(path.join(root,'.agent-workflow/project.yaml'),JSON.stringify(project));
  const run=await createWorkflowRun({projectName:project.project.name,projectRootUri:root,projectProfile:'enterprise',projectConfig:project,workflow,task:'Synthetic recovery fixture',autonomy:'1',policyProfile:'local',policySnapshot:project,policySnapshotHash:canonicalJsonHash(project)});
  const old=await claimNextWorkflowTask({runId:run.runId,workerId:'synthetic-old',providerIds:['mock'],defaultProviderId:'mock'});assert.ok(old);
  await startWorkflowTask({taskId:old.taskId,runId:old.runId,workerId:old.workerId!,fencingToken:old.fencingToken});
  const scope={runId:old.runId,stageId:old.stageId,fencingToken:String(BigInt(old.fencingToken)+1n)};
  const observe=async(invocationId:string,phase:string,extra:Record<string,unknown>={})=>recordRunAction({runId:old.runId,taskId:old.taskId,agentId:old.agentId,actionType:'provider_dispatch_observation',target:'mock',summary:'Synthetic dispatch observation',artifactKind:'provider_dispatch_observation',artifactContent:{invocationId,phase,providerId:'mock',stageId:old.stageId,fencingToken:old.fencingToken,...extra}});
  const closed=randomUUID();await observe(closed,'dispatching');assert.deepEqual(await unresolvedProviderDispatches(scope),[closed]);
  assert.deepEqual(await unresolvedProviderDispatches({...scope,fencingToken:old.fencingToken}),[]);
  assert.deepEqual(await unresolvedProviderDispatches({...scope,stageId:'other-stage'}),[]);
  assert.deepEqual(await unresolvedProviderDispatches({...scope,runId:randomUUID()}),[]);
  await observe(closed,'completed',{providerId:'foreign-provider'});assert.deepEqual(await unresolvedProviderDispatches(scope),[closed]);
  await observe(closed,'completed');assert.deepEqual(await unresolvedProviderDispatches(scope),[]);
  const legacy=randomUUID();await observe(legacy,'dispatching',{fencingToken:null});
  assert.deepEqual(await unresolvedProviderDispatches(scope),[legacy]);
  await observe(legacy,'failed');assert.deepEqual(await unresolvedProviderDispatches(scope),[legacy]);
  await observe(legacy,'failed',{fencingToken:null});assert.deepEqual(await unresolvedProviderDispatches(scope),[]);
  const pending=randomUUID();await observe(pending,'dispatching');
  await withClient(async client=>{await client.query("update workflow_tasks set lease_expires_at=now()-interval '1 second' where id=$1",[old.taskId]);});
  assert.equal((await requeueExpiredWorkflowTaskLeases({runId:run.runId,actor:'synthetic-clock',reason:'Synthetic restart'})).requeuedTasks,1);
  const result=await runWorkerOnce(1,{runId:run.runId,workerId:'synthetic-new',projectRootUri:root,providerIds:['mock'],strictProviderIds:['mock'],defaultProviderId:'mock',recoverExpiredLeases:false});
  assert.equal(result.claimed,1);assert.equal(result.completed,0);assert.deepEqual(result.providerFailures,[]);
  const state=await withClient(async client=>(await client.query('select status from workflow_tasks where id=$1',[old.taskId])).rows[0]);
  assert.equal(state.status,'blocked');
  const starts=await withClient(async client=>(await client.query("select count(*)::int count from action_receipts where run_id=$1 and action_type='provider_dispatch_observation' and metadata->>'phase'='dispatching'",[old.runId])).rows[0].count);
  assert.equal(starts,3,'No provider dispatch followed the unresolved start');
  for(const operation of ['replay','resume','reinstate','supersede'] as const){
   await withClient(client=>assert.rejects(assertGenericRunRecoveryAllowed(client,old.runId,operation),/unresolved provider dispatch/iu));
  }
  await withClient(client=>assertGenericRunRecoveryAllowed(client,old.runId,'dismiss'));
  const before=await withClient(async client=>(await client.query('select id,status,replacement_run_id from workflow_runs where project_id=(select project_id from workflow_runs where id=$1) order by id',[old.runId])).rows);
  assert.equal(before.length,1);
  await assert.rejects(replayWorkflowRun({sourceRunId:old.runId,actor:'synthetic-operator',reason:'Synthetic fresh replay',preserveCompletedCheckpoints:false}),/unresolved provider dispatch/iu);
  const after=await withClient(async client=>(await client.query('select id,status,replacement_run_id from workflow_runs where project_id=(select project_id from workflow_runs where id=$1) order by id',[old.runId])).rows);
  assert.deepEqual(after,before,'Refused replay preserves original history and creates no replacement');
  const legacyReplay=await createWorkflowRun({projectName:project.project.name,projectRootUri:root,projectProfile:'enterprise',projectConfig:project,workflow,task:'Synthetic legacy replay',autonomy:'1',policyProfile:'local',policySnapshot:project,policySnapshotHash:canonicalJsonHash(project),evaluationMetadata:{replayOfRunId:old.runId}});
  const nestedReplay=await createWorkflowRun({projectName:project.project.name,projectRootUri:root,projectProfile:'enterprise',projectConfig:project,workflow,task:'Synthetic nested replay',autonomy:'1',policyProfile:'local',policySnapshot:project,policySnapshotHash:canonicalJsonHash(project),evaluationMetadata:{replayOfRunId:legacyReplay.runId}});
  await withClient(client=>assert.rejects(assertGenericRunRecoveryAllowed(client,nestedReplay.runId,'replay'),/unresolved provider dispatch/iu));
  await observe(pending,'failed');
  await withClient(client=>assertGenericRunRecoveryAllowed(client,nestedReplay.runId,'replay'));
  const fresh=await replayWorkflowRun({sourceRunId:old.runId,actor:'synthetic-operator',reason:'Synthetic reconciled replay',preserveCompletedCheckpoints:false});
  assert.ok(fresh,'A reconciled source can create an explicitly requested replacement');
 }finally{for(const [key,value] of previous){if(value===undefined)delete process.env[key];else process.env[key]=value;}await fs.rm(root,{recursive:true,force:true});}
});

test('provider recovery lineage exceeding its audit bound fails closed',async()=>{
 assert.match(new URL(databaseUrl()).pathname,/^\/agentflow_suite_test_[a-f0-9]{32}$/u);
 await withClient(async client=>{await client.query('begin');try{
  await client.query("set local statement_timeout='5000ms'");
  await client.query("create temporary table workflow_runs on commit drop as select n,gen_random_uuid() id,$1::uuid project_id,'{}'::jsonb evaluation_metadata from generate_series(1,1001)n",[randomUUID()]);
  await client.query("update workflow_runs child set evaluation_metadata=jsonb_build_object('replayOfRunId',parent.id::text) from workflow_runs parent where parent.n=child.n+1");
  await client.query('create temporary table action_receipts(run_id uuid,action_type text,metadata jsonb) on commit drop');
  const root=(await client.query('select id::text from workflow_runs where n=1')).rows[0].id;
  await assert.rejects(assertProviderDispatchRecoveryAllowed(client,root),/bounded audit/iu);
 }finally{await client.query('rollback');}});
});
