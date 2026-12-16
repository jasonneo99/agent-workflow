import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {projectConfigSchema} from '../../agent-registry/src/schemas.js';
import {executeAllowedCommand} from '../../local-tools/src/command-executor.js';
import {ENVIRONMENT_COMMAND,planRunEnvironment,runProcess,selectEnvironment,runEnvironmentsSchema} from './index.js';
import {prepareRunWorkspace,pipelineEnvironmentPlans} from './workspace.js';
import {createRepairCheckpoint,createCurrentRevisionCheckpoint,REPAIR_COMMIT_COMMAND,verifyRepairCheckpoint} from './repair-checkpoint.js';
import {planSourceIntegration,publishSourceIntegration} from '../../workflow-engine/src/source-integration.js';

async function fixture(){
 const parent=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'prepared-workspace-'))),canonicalRoot=path.join(parent,'project');
 await fs.mkdir(canonicalRoot);await fs.mkdir(path.join(canonicalRoot,'src'));await fs.mkdir(path.join(canonicalRoot,'tests'));await fs.mkdir(path.join(canonicalRoot,'.agent-workflow'));
 const git=async(root:string,...args:string[])=>{const r=await runProcess(['git',...args],{cwd:root,timeoutMs:10000,maxOutputChars:100000});assert.equal(r.exitCode,0,r.stderr);return r.stdout.trim();};
 await fs.writeFile(path.join(canonicalRoot,'.gitignore'),'.agent-workflow/runtime/\n');
 await fs.writeFile(path.join(canonicalRoot,'src/value.js'),'export const value = 1;\n');
 await fs.writeFile(path.join(canonicalRoot,'tests/value.test.js'),"import test from 'node:test';import assert from 'node:assert/strict';import {value} from '../src/value.js';test('value',()=>assert.equal(value,2));\n");
 await fs.writeFile(path.join(canonicalRoot,'unrelated.txt'),'baseline\n');
 await git(canonicalRoot,'init','-b','main');await git(canonicalRoot,'config','user.name','Synthetic Developer');await git(canonicalRoot,'config','user.email','dev@example.com');await git(canonicalRoot,'config','commit.gpgsign','false');
 await git(canonicalRoot,'add','.');await git(canonicalRoot,'commit','-m','Synthetic baseline');
 await fs.writeFile(path.join(canonicalRoot,'AGENTS.md'),'Private runtime context must never enter a candidate commit.\n');
 await fs.writeFile(path.join(canonicalRoot,'.agent-workflow/project.yaml'),'project: {name: private-overlay-fixture}\n');
 await fs.writeFile(path.join(canonicalRoot,'src/value.js'),'export const value = 2;\n');
 await fs.writeFile(path.join(canonicalRoot,'unrelated.txt'),'unrelated staged work\n');await git(canonicalRoot,'add','unrelated.txt');
 const command='node --test tests/value.test.js';
 const project=projectConfigSchema.parse({project:{name:'Portable fixture'},execution:{repair_commits:{enabled:true},environments:{default_profile:'test',profiles:{test:{kind:'native',platform:`${process.platform}/${process.arch==='x64'?'amd64':process.arch}`,source_paths:['src','tests'],readiness:[{argv:['node','--version']}],verification:[{commands:[command],format:'node-test',expected_tests:1}]}}}},actions:{allowed_commands:[command,'node --version',ENVIRONMENT_COMMAND,REPAIR_COMMIT_COMMAND],allowed_write_paths:['src/**','tests/**']}});
 const plan=await planRunEnvironment({cwd:canonicalRoot,project,context:{runId:'fresh-run'}});
 const prepare=()=>prepareRunWorkspace({canonicalRoot,runId:'fresh-run',plans:[plan],runtimeRoot:path.join(parent,'workspaces'),assertAuthority:async()=>{}});
 const validate=async(root:string,taskId:string)=>{const result=await executeAllowedCommand({cwd:root,project,commandLine:command,environmentContext:{runId:'fresh-run',taskId,requireVerification:true,requireEnvironment:true,managedSource:true}});assert.equal(result.verificationRecipe?.status,'passed',result.stderr);return path.relative(root,result.environment!.receiptPath!);};
 return {parent,canonicalRoot,git,project,plan,prepare,validate,cleanup:()=>fs.rm(parent,{recursive:true,force:true})};
}
test('an explicit source baseline is snapshotted without granting command fallback or changing legacy defaults',async()=>{
 const f=await fixture();try{
  const legacy=runEnvironmentsSchema.parse(f.project.execution.environments);
  assert.equal(Object.hasOwn(legacy,'baseline_profile'),false);assert.equal(selectEnvironment(f.project,{runId:'legacy'},'unmatched'),legacy.default_profile);
  assert.equal(runEnvironmentsSchema.safeParse({...legacy,baseline_profile:'missing'}).success,false);
  const environments=f.project.execution.environments!;delete environments.default_profile;environments.baseline_profile='test';
  const command=environments.profiles.test!.verification[0]!.commands[0]!;
  environments.selectors=[{command,profile:'test'}];f.project.actions.allowed_commands=[ENVIRONMENT_COMMAND,'node *'];
  const plans=await pipelineEnvironmentPlans(f.canonicalRoot,f.project,'baseline-plan','feature','architecture');
  assert.deepEqual(plans.map(plan=>plan.profile),['test']);assert.ok(plans[0]!.sourceFiles.some(file=>file.path==='src/value.js'));
  assert.equal(selectEnvironment(f.project,{runId:'baseline-plan'},command),'test');
  const native='xcodebuild -project Synthetic.xcodeproj';f.project.actions.allowed_commands.push(native);
  assert.equal(selectEnvironment(f.project,{runId:'baseline-plan'},native),null);
  await assert.rejects(executeAllowedCommand({cwd:f.canonicalRoot,project:f.project,commandLine:native,environmentContext:{runId:'baseline-plan',requireEnvironment:true}}),/declared prepared environment/);
 }finally{await f.cleanup();}
});
test('preparation snapshots dirty declared source without consuming canonical staging or committing private context; reuse preserves writes',async()=>{
 const f=await fixture();try{
  const head=await f.git(f.canonicalRoot,'rev-parse','HEAD'),staged=await f.git(f.canonicalRoot,'diff','--cached');
  const workspace=await f.prepare();
  assert.equal(await f.git(f.canonicalRoot,'rev-parse','HEAD'),head);assert.equal(await f.git(f.canonicalRoot,'diff','--cached'),staged);
  assert.equal(await fs.readFile(path.join(workspace.root,'src/value.js'),'utf8'),'export const value = 2;\n');
  assert.equal(await f.git(workspace.root,'status','--porcelain'),'');
  assert.ok(!(await f.git(workspace.root,'ls-files')).includes('project-context'));
  assert.ok(!(await f.git(workspace.root,'ls-files')).includes('AGENTS.md'));
  assert.match(await fs.readFile(path.join(workspace.root,workspace.contextRoot,'AGENTS.md'),'utf8'),/Private runtime context/);
  await fs.writeFile(path.join(workspace.root,'src/value.js'),'export const value = 3;\n');
  assert.equal((await f.prepare()).baselineCommit,workspace.baselineCommit);
  assert.equal(await fs.readFile(path.join(workspace.root,'src/value.js'),'utf8'),'export const value = 3;\n');
 }finally{await f.cleanup();}
});
test('an unchanged current revision needs real fresh independent test evidence and makes no artificial commit',async()=>{
 const f=await fixture();try{
  const workspace=await f.prepare(),validationReceipt=await f.validate(workspace.root,'repair');
  const candidate=await createCurrentRevisionCheckpoint({cwd:workspace.root,project:f.project,runId:workspace.runId,validationReceipt,assertAuthority:async()=>{}});
  await assert.rejects(createCurrentRevisionCheckpoint({cwd:workspace.root,project:f.project,runId:workspace.runId,taskId:'foreign-task',validationReceipt,assertAuthority:async()=>{}}),/another task/);
  assert.equal(candidate.changeStatus,'unchanged');assert.equal(candidate.commit,workspace.baselineCommit);assert.deepEqual(candidate.files,[]);
  await assert.rejects(verifyRepairCheckpoint({cwd:workspace.root,candidateReceipt:path.relative(workspace.root,candidate.receiptPath!),validationReceipt}),/Independent verification/);
  const independent=await f.validate(workspace.root,'verify');
  const plan=await planSourceIntegration(workspace,candidate,independent);
  assert.deepEqual(plan.files,[]);
  const before=await f.git(f.canonicalRoot,'rev-parse','HEAD');
  assert.deepEqual(await publishSourceIntegration(plan,f.project,async()=>{}),{commit:before,changed:false});
  assert.equal(await f.git(f.canonicalRoot,'diff','--cached','--name-only'),'unrelated.txt');
 }finally{await f.cleanup();}
});
test('verified source publication commits only the owned delta and preserves unrelated staged content',async()=>{
 const f=await fixture();try{
  const workspace=await f.prepare();await fs.writeFile(path.join(workspace.root,'src/value.js'),'// reviewed change\nexport const value = 2;\n');
  const validationReceipt=await f.validate(workspace.root,'repair');
  const candidate=await createRepairCheckpoint({cwd:workspace.root,project:f.project,runId:workspace.runId,expectedParent:workspace.baselineCommit,files:['src/value.js'],validationReceipt,execute:true,assertAuthority:async()=>{}});
  const independent=await f.validate(workspace.root,'verify'),plan=await planSourceIntegration(workspace,candidate,independent);
  assert.deepEqual(plan.files.map(file=>file.path),['src/value.js']);
  const before=await f.git(f.canonicalRoot,'diff','--cached');
  const result=await publishSourceIntegration(plan,f.project,async()=>{});
  assert.equal(result.changed,true);assert.equal(await f.git(f.canonicalRoot,'diff','--cached'),before);
  assert.equal((await f.git(f.canonicalRoot,'rev-list','--parents','-n','1','HEAD')).split(' ').length,2,'canonical history must not merge the preparation snapshot or unrelated candidate ancestors');
  assert.equal(await f.git(f.canonicalRoot,'show','--format=','--first-parent','--name-only','HEAD'),'src/value.js');
  assert.match(await fs.readFile(path.join(f.canonicalRoot,'src/value.js'),'utf8'),/reviewed change/);
 }finally{await f.cleanup();}
});
test('canonical dependency drift and aliased workspace parents fail closed before publication',async()=>{
 const f=await fixture();try{
  const real=path.join(f.parent,'elsewhere');await fs.mkdir(real);await fs.symlink(real,path.join(f.parent,'alias'));
  await assert.rejects(prepareRunWorkspace({canonicalRoot:f.canonicalRoot,runId:'alias-run',plans:[f.plan],runtimeRoot:path.join(f.parent,'alias','nested'),assertAuthority:async()=>{}}),/alias/);
  assert.deepEqual(await fs.readdir(real),[]);
  const workspace=await f.prepare(),validationReceipt=await f.validate(workspace.root,'repair');
  const candidate=await createCurrentRevisionCheckpoint({cwd:workspace.root,project:f.project,runId:workspace.runId,validationReceipt,assertAuthority:async()=>{}}),independent=await f.validate(workspace.root,'verify');
  await fs.appendFile(path.join(f.canonicalRoot,'tests/value.test.js'),'// concurrent owner\n');
  await assert.rejects(planSourceIntegration(workspace,candidate,independent),/dependency changed/);
 }finally{await f.cleanup();}
});

test('a project without environment profiles gets an actionable source-execution blocker', async () => {
  const project = projectConfigSchema.parse({ project: { name: 'No environments' } });
  await assert.rejects(pipelineEnvironmentPlans(os.tmpdir(), project, 'run-1', 'build-feature', 'implement'), /docs\/run-environments\.md.*environments --project/su);
});
test('run receipts travel with the tested candidate into the canonical commit',async()=>{
 const f=await fixture();try{
  const note='.agent-workflow/receipts/example.md',kept='.agent-workflow/receipts/kept.md';
  f.project.actions.allowed_write_paths.push('.agent-workflow/receipts/**');
  await fs.mkdir(path.join(f.canonicalRoot,'.agent-workflow/receipts'),{recursive:true});await fs.writeFile(path.join(f.canonicalRoot,kept),'before\n');
  await f.git(f.canonicalRoot,'add',kept);await f.git(f.canonicalRoot,'commit','-m','Existing receipt','--',kept);
  const workspace=await f.prepare(),write=async(relative:string,body:string,mode=0o644)=>{await fs.mkdir(path.dirname(path.join(workspace.root,relative)),{recursive:true});await fs.writeFile(path.join(workspace.root,relative),body,{mode});};
  await write('src/value.js','// reviewed change\nexport const value = 2;\n');await write(note,'# Synthetic receipt\n');await write(kept,'before\nafter\n');
  const validationReceipt=await f.validate(workspace.root,'repair');
  const commit=(files:string[],project=f.project)=>createRepairCheckpoint({cwd:workspace.root,project,runId:workspace.runId,expectedParent:workspace.baselineCommit,files,validationReceipt,execute:true,assertAuthority:async()=>{}});
  const files=['src/value.js',note,kept];
  const narrow=projectConfigSchema.parse({...f.project,actions:{...f.project.actions,allowed_write_paths:['src/**']}});
  await assert.rejects(commit(files,narrow),/not allowed/,'write policy still decides');
  await assert.rejects(commit(['src/value.js',kept]),/run-owned commit scope/,'every dirty receipt must be owned by the run');
  for(const [relative,mode] of [['.agent-workflow/receipts/tool.js',0o644],['.agent-workflow/notes.md',0o644],['.agent-workflow/receipts/run.md',0o755]] as const){
   await write(relative,'synthetic\n',mode);f.project.actions.allowed_write_paths.push(relative);
   await assert.rejects(commit([...files,relative]),/no current validation binding|not a plain, bounded/,relative);
   await fs.rm(path.join(workspace.root,relative));
  }
  await fs.symlink(path.join(workspace.root,'src/value.js'),path.join(workspace.root,'.agent-workflow/receipts/link.md'));
  await assert.rejects(commit([...files,'.agent-workflow/receipts/link.md']),/not a plain, bounded/);
  await fs.rm(path.join(workspace.root,'.agent-workflow/receipts/link.md'));
  const candidate=await commit(files),independent=await f.validate(workspace.root,'verify');
  await fs.writeFile(path.join(f.canonicalRoot,kept),'changed by someone else\n');
  await assert.rejects(planSourceIntegration(workspace,candidate,independent),/changed after preparation/,'a concurrent receipt edit is never overwritten');
  await fs.writeFile(path.join(f.canonicalRoot,kept),'before\n');
  const plan=await planSourceIntegration(workspace,candidate,independent);
  assert.deepEqual(plan.files.map(file=>file.path).sort(),[...files].sort());
  assert.equal((await publishSourceIntegration(plan,f.project,async()=>{})).changed,true);
  assert.equal(await f.git(f.canonicalRoot,'show','HEAD:'+note),'# Synthetic receipt');
  assert.equal(await f.git(f.canonicalRoot,'show','HEAD:'+kept),'before\nafter');
  assert.equal(await f.git(f.canonicalRoot,'diff','--cached','--name-only'),'unrelated.txt');
 }finally{await f.cleanup();}
});
