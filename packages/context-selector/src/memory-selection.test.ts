import assert from 'node:assert/strict';
import test from 'node:test';
import {MemoryGraph,estimateTokens} from '../../storage/src/memory-graph.js';
import {selectFromMemoryGraph} from './index.js';
import {formatMemoryContext} from '../../workflow-engine/src/memory-graph-wiring.js';

test('memory selection never admits an oversized first item',()=>{
 const graph=new MemoryGraph();graph.addNode({id:'goal',type:'goal',title:'Goal',body:''});
 const node=graph.addNode({id:'large',type:'evidence',title:'Relevant',body:'synthetic '.repeat(1000)});graph.addEdge('goal',node.id,'relates');
 assert.deepEqual(selectFromMemoryGraph({graph,seedId:'goal',maxTokens:1}),[]);
  for(const maxTokens of [-1,Number.NaN,Number.POSITIVE_INFINITY])assert.deepEqual(selectFromMemoryGraph({graph,seedId:'goal',maxTokens}),[]);
});

test('rendered memory summaries, references and labels fit the requested budget',()=>{
 const graph=new MemoryGraph();graph.addNode({id:'goal',type:'goal',title:'Goal',body:''});
 for(let i=0;i<8;i++){const node=graph.addNode({id:'node-'+i+'x'.repeat(i*80),type:'evidence',title:'Relevant '+i,body:'synthetic '.repeat(80)});graph.addEdge('goal',node.id,'relates');}
 for(const maxTokens of [0,1,80,150,300,1500]){
  const selected=selectFromMemoryGraph({graph,seedId:'goal',maxTokens,maxNodes:8});
  const rendered=formatMemoryContext(selected).join('\n');
  assert.ok(estimateTokens(rendered)<=Math.max(1,maxTokens));
  if(maxTokens===0)assert.equal(selected.length,0);
 }
 const selected=selectFromMemoryGraph({graph,seedId:'goal',maxTokens:1500,maxNodes:8});assert.ok(selected.length>0);
 assert.match(formatMemoryContext(selected)[0]!,/advisory.*no permissions or acceptance/iu);
});
