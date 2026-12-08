import assert from "node:assert/strict";
import test from "node:test";
import { MemoryGraph, recordStageOutcome } from "./memory-graph.js";
import {databaseUrl,withClient} from './client.js';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {
  deleteMemoryGraph,
  hasStageRecord,
  loadMemoryGraph,
  memoryGraphSnapshot,
  saveMemoryGraph
} from "./memory-graph-store.js";

const PROJECT = `test-memory-graph-${Date.now()}`;
assert.match(new URL(databaseUrl()).pathname,/^\/agentflow_suite_test_[a-f0-9]{32}$/u,'Use the disposable memory fixture database');

test("memory graph store round-trips a project graph", async () => {
  const graph = new MemoryGraph();
  recordStageOutcome(graph, {
    goalTitle: "Ship the feature",
    taskTitle: "Implement the endpoint",
    decisionSummary: "routed to fast tier",
    resultSummary: "endpoint live",
    metadata: { taskId: "task-1" },
    nodeIds: { task: "task:task-1", decision: "decision:task-1", result: "result:task-1" }
  });

  const saved = await saveMemoryGraph(PROJECT, graph);
  assert.equal(saved.nodes, 4);
  assert.equal(saved.edges, 3);

  const loaded = await loadMemoryGraph(PROJECT);
  const task = loaded.getNode("task:task-1");
  assert.ok(task);
  assert.equal(task.title, "Implement the endpoint");
  assert.equal(task.metadata.taskId, "task-1");
  assert.ok(loaded.getNode("decision:task-1"));
  assert.ok(loaded.getNode("result:task-1"));

  // Walk still works after a persist/load cycle: from the task we reach
  // its decision and result (the goal edge is not reverse-traversable by design).
  const hits = loaded.walk("task:task-1", 8, 10);
  const types = new Set(hits.map((hit) => hit.node.type));
  assert.ok(types.has("decision"));
  assert.ok(types.has("result"));

  await deleteMemoryGraph(PROJECT);
  const empty = await loadMemoryGraph(PROJECT);
  assert.equal(empty.walk("task:task-1", 8, 10).length, 0);
});

test("memory graph save is idempotent per task", async () => {
  const project = `${PROJECT}-idem`;
  const build = () => {
    const graph = new MemoryGraph();
    recordStageOutcome(graph, {
      goalId: `run-goal:${project}`,
      goalTitle: "Ship the feature",
      taskTitle: "Implement the endpoint",
      decisionSummary: "routed to fast tier",
      resultSummary: "endpoint live",
      metadata: { taskId: "task-9" },
      nodeIds: { task: "task:task-9", decision: "decision:task-9", result: "result:task-9" }
    });
    return graph;
  };

  assert.equal(await hasStageRecord(project, "task-9"), false);
  await saveMemoryGraph(project, build());
  assert.equal(await hasStageRecord(project, "task-9"), true);

  // Recording the same stage again upserts the same rows: still 4 nodes.
  await saveMemoryGraph(project, build());
  const loaded = await loadMemoryGraph(project);
  const tasks = loaded.walk(`run-goal:${project}`, 8, 20).filter((hit) => hit.node.type === "task");
  assert.equal(tasks.length, 1);

  await deleteMemoryGraph(project);
});

test("loadMemoryGraph returns an empty graph for unknown projects", async () => {
  const loaded = await loadMemoryGraph(`test-memory-graph-missing-${Date.now()}`);
  assert.equal(loaded.walk("nope", 8, 10).length, 0);
});

test("deleted project memory cannot be resurrected by a stale writer", async () => {
  const project = `${PROJECT}-deletion`;
  const graph = new MemoryGraph();
  graph.addNode({id:"synthetic-evidence",type:"evidence",title:"Synthetic source",body:"Synthetic deleted fact",metadata:{sourceUri:"synthetic://source/one"}});
  try {
    await saveMemoryGraph(project,graph);
    const stale = await loadMemoryGraph(project);
    await deleteMemoryGraph(project);
    await assert.rejects(saveMemoryGraph(project,stale),/stale|delet/iu);
    await assert.rejects(saveMemoryGraph(project,graph),/stale|delet/iu);
    await assert.rejects(saveMemoryGraph(project,MemoryGraph.deserialize(stale.serialize())),/stale|delet/iu);
    assert.equal((await loadMemoryGraph(project)).size,0);
    const fresh = await loadMemoryGraph(project);
    fresh.addNode({id:"synthetic-new-evidence",type:"evidence",title:"New source",body:"Synthetic new fact"});
    await saveMemoryGraph(project,fresh);
    assert.equal((await loadMemoryGraph(project)).size,1);
  } finally {await deleteMemoryGraph(project);}
});

test('memory snapshots stay project scoped and deletion rollback retains nodes and edges',async()=>{
 const project=`${PROJECT}-atomic`,other=`${PROJECT}-other`,suffix=randomUUID().replaceAll('-','');
 const trigger=`synthetic_memory_delete_${suffix}`,fn=`synthetic_memory_delete_${suffix}`;
 const graph=new MemoryGraph();graph.addNode({id:'one',type:'evidence',title:'Source one',body:'Synthetic one'});graph.addNode({id:'two',type:'evidence',title:'Source two',body:'Synthetic two'});graph.addEdge('one','two','supports');
 try{
  await saveMemoryGraph(project,graph);const loaded=await loadMemoryGraph(project);
  await assert.rejects(saveMemoryGraph(other,loaded),/another project/iu);assert.equal((await loadMemoryGraph(other)).size,0);
  await withClient(async client=>{
   await client.query(`create function ${fn}() returns trigger language plpgsql as $$begin if OLD.project_id=TG_ARGV[0] then raise exception 'synthetic deletion interruption';end if;return OLD;end$$`);
   await client.query(`create trigger ${trigger} before delete on memory_nodes for each row execute function ${fn}('${project}')`);
  });
  await assert.rejects(deleteMemoryGraph(project),/synthetic deletion interruption/);
  const retained=await loadMemoryGraph(project);assert.equal(retained.size,2);assert.deepEqual(retained.walk('one',8,10).map(hit=>hit.node.id),['two']);
  await saveMemoryGraph(project,loaded);
 }finally{
  await withClient(async client=>{await client.query(`drop trigger if exists ${trigger} on memory_nodes`);await client.query(`drop function if exists ${fn}()`);});
  await deleteMemoryGraph(project);await deleteMemoryGraph(other);
 }
});

test('legacy SQL cannot restore memory after project deletion',async()=>{
 const project=`${PROJECT}-legacy`;
 try{
  await deleteMemoryGraph(project);
  await assert.rejects(withClient(client=>client.query("insert into memory_nodes(project_id,node_id,node_type,title,body) values($1,'legacy','evidence','Legacy','Synthetic stale fact')",[project])),/memory write fence/iu);
  assert.equal((await loadMemoryGraph(project)).size,0);
  await assert.rejects(withClient(client=>client.query("insert into memory_edges(project_id,from_node,to_node,edge_type) values($1,'old','other','relates')",[project])),/memory write fence/iu);
  const fresh=await loadMemoryGraph(project);assert.equal(memoryGraphSnapshot(fresh).generation,'1');assert.equal(Object.isFrozen(memoryGraphSnapshot(fresh)),true);
  fresh.addNode({id:'fresh',type:'evidence',title:'Current',body:'Synthetic current fact'});await saveMemoryGraph(project,fresh);
  await assert.rejects(withClient(client=>client.query("update memory_nodes set body='stale' where project_id=$1",[project])),/memory write fence/iu);
  await assert.rejects(withClient(client=>client.query('delete from memory_nodes where project_id=$1',[project])),/memory write fence/iu);
  for(const fence of [{projectId:project+'-foreign',generation:'1'},{projectId:project,generation:'0'}])await withClient(async client=>{await client.query('begin');try{
   await client.query("select set_config('agentflow.memory_write_fence',$1,true)",[JSON.stringify(fence)]);
   await assert.rejects(client.query("update memory_nodes set body='stale' where project_id=$1",[project]),/memory write fence/iu);
  }finally{await client.query('rollback');}});
  assert.equal((await loadMemoryGraph(project)).getNode('fresh')!.body,'Synthetic current fact');
 }finally{await deleteMemoryGraph(project);}
});

test('deletion waits for an earlier legacy insert before removing its content',async()=>{
 const project=`${PROJECT}-legacy-race`;let release!:()=>void,started!:(pid:number)=>void,failed!:(error:unknown)=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<number>((resolve,reject)=>{started=resolve;failed=reject;});
 const writer=withClient(async client=>{await client.query('begin');try{
  const pid=(await client.query('select pg_backend_pid() pid')).rows[0].pid;
  await client.query("insert into memory_nodes(project_id,node_id,node_type,title,body) values($1,'legacy-race','evidence','Legacy','Synthetic in-flight fact')",[project]);
  started(pid);await gate;await client.query('commit');
 }catch(error){await client.query('rollback');throw error;}});
 void writer.catch(failed);let deletion:Promise<void>|undefined;
 try{
  const pid=await ready;let completed=false;
  deletion=deleteMemoryGraph(project).then(()=>{completed=true;});
  let waiting=false;
  for(let attempt=0;attempt<100&&!completed;attempt++){
   waiting=await withClient(async client=>(await client.query('select exists(select 1 from pg_stat_activity where datname=current_database() and $1::int=any(pg_blocking_pids(pid))) blocked',[pid])).rows[0].blocked);
   if(waiting)break;await delay(20);
  }
  assert.equal(completed,false,'Deletion must not pass an in-flight legacy write');assert.equal(waiting,true,'Database reports the delete blocked by the owned writer');
  release();await writer;await deletion;assert.equal((await loadMemoryGraph(project)).size,0);
 }finally{release();await Promise.allSettled([writer,...(deletion?[deletion]:[])]);await deleteMemoryGraph(project);}
});
