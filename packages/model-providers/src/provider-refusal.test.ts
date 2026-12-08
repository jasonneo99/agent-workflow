import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {assertNoProviderRefusal} from './provider-refusal.js';
import {classifyProviderFailure,executeWithProviderFallback,resetProviderFallbackCircuits} from './fallback.js';
import {OpenAIProvider} from './openai.js';
import {OpenAICompatibleProvider} from './openai-compatible.js';
import {clearEgressLog,readEgressLog} from './egress-log.js';
import {projectConfigSchema,workflowSchema} from '../../agent-registry/src/schemas.js';
import {loadAgentRecords} from '../../agent-registry/src/loaders.js';
import {canonicalJsonHash} from '../../policy-engine/src/index.js';
import {createWorkflowRun,seedRegistry} from '../../storage/src/postgres.js';
import {databaseUrl,withClient} from '../../storage/src/client.js';
import {runWorkerOnce} from '../../workflow-engine/src/executor.js';
import type {StageExecutionInput} from './types.js';

test('structured refusal is terminal across adapters, fallback and real worker',async()=>{
 assert.match(new URL(databaseUrl()).pathname,/^\/agentflow_suite_test_[a-f0-9]{32}$/u);
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'synthetic-refusal-')));
 const env={HOME:root,XDG_CONFIG_HOME:root,OPENAI_API_KEY:'synthetic-not-a-credential',OPENAI_MODEL:'synthetic',OPENAI_COMPATIBLE_BASE_URL:'https://synthetic.invalid/v1',OPENAI_COMPATIBLE_MODEL:'synthetic',DEFAULT_MODEL_PROVIDER:'openai-compatible',AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST:JSON.stringify([{provider:'openai-compatible',baseURL:'https://synthetic.invalid/v1',models:['synthetic']}]),AGENTFLOW_PROVIDER_CIRCUIT_STATE:path.join(root,'circuits.json'),AGENTFLOW_EGRESS_LOG_DIR:path.join(root,'egress'),AGENTFLOW_FLEET_USAGE_DIRECT:'false'};
 const previous=new Map(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const previousFetch=globalThis.fetch;let requests=0;let response:any={};clearEgressLog();
 globalThis.fetch=async()=>{requests++;return new Response(JSON.stringify(response),{status:200,headers:{'content-type':'application/json'}});};
 try{
  const project=projectConfigSchema.parse({project:{name:'Synthetic refusal '+randomUUID()}});
  const input={runId:'synthetic',taskId:'synthetic',workflowId:'synthetic',stageId:'verify',projectConfig:project,workflowTask:'Synthetic',agentId:'task-triager',agentName:'Synthetic',agentPrompt:'Synthetic',stageGoal:'Synthetic',compiledBrief:'Synthetic',priorReceipts:[],modelOverride:'synthetic'} as StageExecutionInput;
  for(const protocol of ['responses','chat'] as const){
   const provider=protocol==='responses'?new OpenAIProvider():new OpenAICompatibleProvider();
   response=protocol==='responses'?{id:'synthetic',output_text:'',output:[{type:'message',content:[{type:'refusal',refusal:'private sentinel'}]}]}:{id:'synthetic',choices:[{message:{content:null,refusal:'private sentinel'}}],usage:{prompt_tokens:3,completion_tokens:1}};
   for(const invoke of [()=>provider.executeStage(input),()=>provider.summarizeFile!({sourceUri:'synthetic://source',content:'Synthetic',deterministicSummary:'Synthetic'})]){
    const before=requests;await assert.rejects(invoke,error=>{const failure=classifyProviderFailure(error);assert.equal(failure.kind,'refusal');assert.equal(failure.transient,false);assert.doesNotMatch(failure.message,/private sentinel/);return true;});assert.equal(requests,before+1);
   }
  }
  assert.throws(()=>assertNoProviderRefusal({choices:[{finish_reason:'content_filter'}]},'chat'),{kind:'refusal'});
  assert.doesNotThrow(()=>assertNoProviderRefusal({choices:[{message:{content:'I refuse to guess',refusal:null}}]},'chat'));
  assert.equal(classifyProviderFailure({status:400,code:'content_policy_violation',message:'private sentinel',retryable:true}).kind,'refusal');
  assert.equal(classifyProviderFailure({code:'ECONNREFUSED'}).kind,'provider_outage');
  response={id:'synthetic',choices:[{message:{content:null,refusal:'private sentinel'}}]};
  resetProviderFallbackCircuits();let backups=0;const before=requests;
  const execute=()=>executeWithProviderFallback({providerId:'openai-compatible',stageInput:input,circuitStatePath:null,policy:{chains:{'openai-compatible':[{provider:'backup',fleetApproved:true,dataPolicy:'approved'}]},maxRetries:3,circuitFailureThreshold:1,circuitCooldownMs:60000,allowQuotaFallback:true},providerFactory:id=>{if(id==='openai-compatible')return new OpenAICompatibleProvider();backups++;throw Error('Backup forbidden');}});
  await assert.rejects(execute,{kind:'refusal'});await assert.rejects(execute,{kind:'refusal'});
  assert.equal(requests,before+2);assert.equal(backups,0);
  const workflow=workflowSchema.parse({id:'synthetic-refusal-'+randomUUID(),name:'Synthetic refusal',description:'Synthetic readonly case',lead:'task-triager',execution:{kind:'read-only'},stages:[{id:'verify',agent:'task-triager',goal:'Synthetic',output:'evidence'}]});
  await seedRegistry(await loadAgentRecords(process.cwd()),[{path:'synthetic/workflow',value:workflow}]);
  await fs.mkdir(path.join(root,'.agent-workflow'));await fs.writeFile(path.join(root,'.agent-workflow/project.yaml'),JSON.stringify(project));
  const run=await createWorkflowRun({projectName:project.project.name,projectRootUri:root,projectProfile:'enterprise',projectConfig:project,workflow,task:'Synthetic refusal fixture',autonomy:'1',policyProfile:'local',policySnapshot:project,policySnapshotHash:canonicalJsonHash(project),providerOverride:'openai-compatible'});
  const prior=requests;
  const result=await runWorkerOnce(1,{runId:run.runId,workerId:'synthetic-worker',projectRootUri:root,providerIds:['openai-compatible'],strictProviderIds:['openai-compatible'],defaultProviderId:'openai-compatible',recoverExpiredLeases:false});
  assert.equal(result.completed,0);assert.deepEqual(result.providerFailures,[]);assert.equal(requests,prior+1);
  const evidence=await withClient(async c=>({tasks:(await c.query('select status from workflow_tasks where run_id=$1',[run.runId])).rows,receipts:(await c.query('select action_type,metadata from action_receipts where run_id=$1',[run.runId])).rows}));
  assert.equal(evidence.tasks[0].status,'blocked');assert.ok(evidence.receipts.some(r=>r.action_type==='model_route_refused'&&r.metadata.status==='refused'));
  assert.equal(evidence.receipts.some(r=>r.action_type==='stage_failed'),false);assert.doesNotMatch(JSON.stringify(evidence),/private sentinel/);
  assert.equal(evidence.receipts.some(r=>r.action_type==='model_route_failed'),false);
  const observations=readEgressLog();assert.ok(observations.length>0);assert.ok(observations.every(row=>row.error==='refusal'));
  assert.ok(observations.some(row=>row.promptTokens===3&&row.completionTokens===1));assert.doesNotMatch(JSON.stringify(observations),/private sentinel/);
  // Actual subprocess/worker path, with a synthetic CLI instead of inference.
  const cli=path.join(root,'synthetic-codex.mjs');
  await fs.writeFile(cli,`#!${process.execPath}\nimport fs from 'node:fs';const a=process.argv.slice(2);if(a.includes('--version'))console.log('codex-cli 0.160.0');else if(a[0]==='login')console.log('Logged in using ChatGPT');else{process.stdin.resume();process.stdin.on('end',()=>{fs.writeFileSync(a[a.indexOf('--output-last-message')+1],'{}');console.log('{"type":"turn.completed"}');});}\n`,{mode:0o700});
  const oldCli=process.env.CODEX_CLI_BIN,oldMode=process.env.CODEX_CLI_AUTH_MODE;
  try{
   process.env.CODEX_CLI_BIN=cli;process.env.CODEX_CLI_AUTH_MODE='chatgpt';delete process.env.AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST;
   const ambiguous=await createWorkflowRun({projectName:project.project.name,projectRootUri:root,projectProfile:'enterprise',projectConfig:project,workflow,task:'Synthetic ambiguous CLI fixture',autonomy:'1',policyProfile:'local',policySnapshot:project,policySnapshotHash:canonicalJsonHash(project),providerOverride:'codex-cli'});
   await runWorkerOnce(1,{runId:ambiguous.runId,workerId:'synthetic-cli-worker',projectRootUri:root,providerIds:['codex-cli'],strictProviderIds:['codex-cli'],defaultProviderId:'codex-cli',recoverExpiredLeases:false});
   const held=await withClient(async c=>({tasks:(await c.query('select status from workflow_tasks where run_id=$1',[ambiguous.runId])).rows,receipts:(await c.query('select action_type,metadata from action_receipts where run_id=$1',[ambiguous.runId])).rows}));
   assert.equal(held.tasks[0].status,'blocked');assert.ok(held.receipts.some(r=>r.action_type==='model_route_unverified'&&r.metadata.failureKind==='unverified_output'));
   assert.equal(held.receipts.some(r=>['stage_failed','model_route_refused'].includes(r.action_type)),false);
  }finally{if(oldCli===undefined)delete process.env.CODEX_CLI_BIN;else process.env.CODEX_CLI_BIN=oldCli;if(oldMode===undefined)delete process.env.CODEX_CLI_AUTH_MODE;else process.env.CODEX_CLI_AUTH_MODE=oldMode;}
 }finally{globalThis.fetch=previousFetch;for(const [key,value] of previous){if(value===undefined)delete process.env[key];else process.env[key]=value;}resetProviderFallbackCircuits();clearEgressLog();await fs.rm(root,{recursive:true,force:true});}
});
