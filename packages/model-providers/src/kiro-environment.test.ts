import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {kiroChildEnvironment} from './kiro-environment.js';
import {KiroProvider} from './kiro.js';
import type {StageExecutionInput} from './types.js';
import {projectConfigSchema} from '../../agent-registry/src/schemas.js';

const forbidden=['DATABASE_URL','PGPASSWORD','REDIS_URL','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN',
 'OPENAI_API_KEY','ANTHROPIC_API_KEY','KIRO_API_KEY','CODEX_HOME','AGENTFLOW_SIGNING_SECRET','GITHUB_TOKEN',
 'FUTURE_SERVICE_CREDENTIAL','NODE_OPTIONS','HTTP_PROXY','HTTPS_PROXY'];

test('Kiro child environment omits unrelated and unknown credentials on every platform',()=>{
 const parent={...Object.fromEntries(forbidden.map(key=>[key,'synthetic-marker'])),PATH:'/synthetic/bin',HOME:'/synthetic/home',
  XDG_CONFIG_HOME:'/synthetic/config',XDG_DATA_HOME:'/synthetic/data',XDG_STATE_HOME:'/synthetic/state'};
 for(const platform of ['darwin','linux','win32'] as const){
  const env=kiroChildEnvironment(parent,platform);
  for(const key of forbidden)assert.equal(Object.hasOwn(env,key),false,key);
  assert.equal(env.HOME,parent.HOME);assert.equal(env.PATH,parent.PATH);assert.equal(env.XDG_DATA_HOME,parent.XDG_DATA_HOME);
 }
 const windows=kiroChildEnvironment({Path:'synthetic-path',USERPROFILE:'synthetic-home',xdg_config_home:'synthetic-config',future_password:'synthetic-marker'},'win32');
 assert.deepEqual(windows,{NO_COLOR:'1',PATH:'synthetic-path',USERPROFILE:'synthetic-home',XDG_CONFIG_HOME:'synthetic-config'});
});

test('actual Kiro readiness, stage and summary spawns omit parent service credentials',{skip:process.platform==='win32'},async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'synthetic-kiro-environment-'));
 const binary=path.join(root,'fake-kiro.mjs'),receipt=path.join(root,'child.jsonl');
 await fs.writeFile(path.join(root,'saved-login-fixture'),'synthetic-only');
 await fs.writeFile(binary,`#!/usr/bin/env node
import fs from 'node:fs';import path from 'node:path';
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(receipt)},JSON.stringify({operation:args[0],present:Object.fromEntries(${JSON.stringify(forbidden)}.map(key=>[key,Object.hasOwn(process.env,key)])),home:process.env.HOME,xdg:process.env.XDG_DATA_HOME,savedLoginReadable:fs.existsSync(path.join(process.env.HOME,'saved-login-fixture'))})+'\\n');
console.log(args[0]==='--version'?'synthetic-kiro':JSON.stringify({outcome:'completed',summary:'synthetic complete',findings:[],requestedCommands:[],requestedFileReads:[],requestedFileWrites:[],keyFacts:[],likelyUseWhen:[]}));
`,{mode:0o700});
 const changes={...Object.fromEntries(forbidden.filter(key=>key!=='NODE_OPTIONS').map(key=>[key,'synthetic-marker'])),HOME:root,XDG_DATA_HOME:root,KIRO_CLI_BIN:binary,AGENTFLOW_EGRESS_LOG_DIR:root};
 const previous=new Map(Object.keys(changes).map(key=>[key,process.env[key]]));
 try{
  Object.assign(process.env,changes);const provider=new KiroProvider();assert.equal((await provider.check()).ready,true);
  await provider.executeStage({runId:'synthetic-run',taskId:'synthetic-task',projectConfig:projectConfigSchema.parse({project:{name:'Synthetic native CLI'}}),workflowId:'synthetic-workflow',workflowTask:'Synthetic fixture',stageId:'verify',agentId:'synthetic-agent',agentName:'Synthetic',agentPrompt:'Synthetic',stageGoal:'Synthetic',compiledBrief:'Synthetic',priorReceipts:[]} as unknown as StageExecutionInput);
  await provider.summarizeFile({sourceUri:'synthetic/file',content:'synthetic content',deterministicSummary:'Synthetic baseline'});
  const observed=(await fs.readFile(receipt,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(observed.length,4);
  for(const row of observed){for(const key of forbidden)assert.equal(row.present[key],false,key);assert.equal(row.home,root);assert.equal(row.xdg,root);assert.equal(row.savedLoginReadable,true);}
 }finally{
  for(const [key,value] of previous){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  await fs.rm(root,{recursive:true,force:true});
 }
});
