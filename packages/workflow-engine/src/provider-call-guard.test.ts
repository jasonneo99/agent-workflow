import assert from 'node:assert/strict';
import test from 'node:test';
import {createProviderCallGuard} from './provider-call-guard.js';
import type {StageExecutionInput} from '../../model-providers/src/types.js';
const policy={chains:{},maxRetries:1,circuitFailureThreshold:3,circuitCooldownMs:60_000,allowQuotaFallback:false};
test('one stage budget covers separately created provider wrappers',async()=>{
 const guard=createProviderCallGuard(policy,{limit:2,observe:async()=>{}});let calls=0;
 const provider=()=>guard({id:'mock',async executeStage(){calls++;return {summary:'ok',artifact:{}};}});
 await provider().executeStage({} as StageExecutionInput);await provider().executeStage({} as StageExecutionInput);
 await assert.rejects(provider().executeStage({} as StageExecutionInput),/Stage-wide provider call budget exhausted/);
 assert.equal(calls,2);
});
test('cancelled dispatch consumes no provider call',async()=>{
 const guard=createProviderCallGuard(policy,{limit:1,observe:async()=>{}}),controller=new AbortController();controller.abort();let calls=0;
 const provider=guard({id:'mock',async executeStage(){calls++;return {summary:'ok',artifact:{}};}});
 await assert.rejects(provider.executeStage({abortSignal:controller.signal} as StageExecutionInput),/cancelled before dispatch/);
 await provider.executeStage({} as StageExecutionInput);assert.equal(calls,1);
});

test('required monitor missing or unavailable prevents dispatch',async()=>{
 for(const observe of [undefined,async()=>{throw new Error('synthetic sink failure');}]){
  let calls=0;const wrapped=createProviderCallGuard(policy,{observe})({id:'mock',async executeStage(){calls++;return {summary:'ok',artifact:{}};}});
  await assert.rejects(wrapped.executeStage({} as StageExecutionInput),{kind:'configuration'});assert.equal(calls,0);
 }
});
test('one monitor invocation binds dispatch and outcome without task content',async()=>{
 const events:any[]=[];let calls=0;const wrapped=createProviderCallGuard(policy,{observe:async event=>{events.push(event);}})({id:'mock',async executeStage(){calls++;assert.equal(events[0].phase,'dispatching');return {summary:'ok',artifact:{}};}});
 await wrapped.executeStage({compiledBrief:'synthetic private prompt'} as StageExecutionInput);
 assert.equal(calls,1);assert.deepEqual(events.map(x=>x.phase),['dispatching','completed']);assert.equal(events[0].invocationId,events[1].invocationId);assert.ok(!JSON.stringify(events).includes('synthetic private prompt'));
});
test('post-dispatch monitor failure stops retries and fallback',async()=>{
 const {executeWithProviderFallback}=await import('../../model-providers/src/fallback.js');let calls=0,factories=0;
 const guard=createProviderCallGuard({...policy,chains:{'*':[{provider:'mock'}]}},{observe:async event=>{if(event.phase!=='dispatching')throw new Error('sink lost after dispatch');}});
 const provider=guard({id:'mock',async executeStage(){calls++;return {summary:'ok',artifact:{}};}});
 await assert.rejects(executeWithProviderFallback({providerId:'mock',stageInput:{} as StageExecutionInput,policy:{...policy,chains:{mock:[{provider:'synthetic-secondary'}]}},providerFactory:()=>{factories++;return provider;},circuitStatePath:null}),{kind:'configuration'});
 assert.equal(calls,1);assert.equal(factories,1);
});
test('failed dispatch is recorded by safe failure kind',async()=>{
 const events:any[]=[];const wrapped=createProviderCallGuard(policy,{observe:async event=>{events.push(event);}})({id:'mock',async executeStage(){throw new Error('synthetic secret body');}});
 await assert.rejects(wrapped.executeStage({} as StageExecutionInput));assert.deepEqual(events.map(x=>x.phase),['dispatching','failed']);assert.equal(events[1].failureKind,'unknown');assert.ok(!JSON.stringify(events).includes('synthetic secret body'));
});
test('cancellation while the dispatch observation persists prevents the call',async()=>{
 const controller=new AbortController();let calls=0;
 const wrapped=createProviderCallGuard(policy,{observe:async event=>{if(event.phase==='dispatching')controller.abort();}})({id:'mock',async executeStage(){calls++;return {summary:'ok',artifact:{}};}});
 await assert.rejects(wrapped.executeStage({abortSignal:controller.signal} as StageExecutionInput),/cancelled during monitoring admission/);assert.equal(calls,0);
});
