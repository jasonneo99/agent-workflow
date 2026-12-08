import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {projectConfigSchema} from '../../agent-registry/src/schemas.js';
import {ENVIRONMENT_COMMAND,planRunEnvironment,runProcess} from './index.js';
import {prepareRunWorkspace} from './workspace.js';

// A superproject pins vendor/lib at its first commit; the canonical checkout
// has that submodule checked out, and the declared remote URL is unreachable.
async function fixture(){
 const parent=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'submodule-workspace-')));
 const env={PATH:process.env.PATH!,HOME:parent,GIT_CONFIG_NOSYSTEM:'1'};
 const git=async(root:string,...args:string[])=>{const r=await runProcess(['env',...Object.entries(env).map(([k,v])=>`${k}=${v}`),'git',...args],{cwd:root,timeoutMs:20000,maxOutputChars:100000});assert.equal(r.exitCode,0,r.stderr);return r.stdout.trim();};
 const init=async(root:string)=>{await fs.mkdir(root,{recursive:true});await git(root,'init','-q','-b','main');await git(root,'config','user.name','Synthetic Developer');await git(root,'config','user.email','dev@example.com');await git(root,'config','commit.gpgsign','false');};
 const library=path.join(parent,'library');await init(library);
 await fs.writeFile(path.join(library,'lib.py'),'VALUE = 1\n');await git(library,'add','.');await git(library,'commit','-qm','Library v1');
 const pin=await git(library,'rev-parse','HEAD');
 await fs.writeFile(path.join(library,'lib.py'),'VALUE = 2\n');await git(library,'commit','-qam','Library v2');
 const canonicalRoot=path.join(parent,'project');await init(canonicalRoot);
 await fs.mkdir(path.join(canonicalRoot,'tests'));await fs.writeFile(path.join(canonicalRoot,'tests/test_value.py'),'VALUE = 1\n');
 await fs.writeFile(path.join(canonicalRoot,'.gitignore'),'.agent-workflow/runtime/\n');
 await git(canonicalRoot,'-c','protocol.file.allow=always','submodule','add','-q',library,'vendor/lib');
 await git(path.join(canonicalRoot,'vendor/lib'),'checkout','-q',pin);
 await git(canonicalRoot,'config','-f','.gitmodules','submodule.vendor/lib.url','https://example.invalid/unreachable/lib.git');
 await git(canonicalRoot,'add','.');await git(canonicalRoot,'commit','-qm','Pin the library');
 const project=projectConfigSchema.parse({project:{name:'Submodule fixture'},execution:{environments:{default_profile:'test',profiles:{test:{kind:'native',platform:`${process.platform}/${process.arch==='x64'?'amd64':process.arch}`,source_paths:['tests','vendor'],readiness:[{argv:['git','--version']}],verification:[]}}}},actions:{allowed_commands:[ENVIRONMENT_COMMAND,'git --version']}});
 const prepare=async(runId:string)=>prepareRunWorkspace({canonicalRoot,runId,plans:[await planRunEnvironment({cwd:canonicalRoot,project,context:{runId}})],runtimeRoot:path.join(parent,'workspaces'),assertAuthority:async()=>{}});
 return {parent,canonicalRoot,library,pin,git,project,prepare,cleanup:()=>fs.rm(parent,{recursive:true,force:true})};
}

test('a run workspace checks out submodules at their pin from the local copy, and snapshots include them',async()=>{
 const f=await fixture();try{
  const configBefore=await fs.readFile(path.join(f.canonicalRoot,'.git/config'),'utf8');
  const plan=await planRunEnvironment({cwd:f.canonicalRoot,project:f.project,context:{runId:'plan'}});
  assert.ok(plan.sourceFiles.some(file=>file.path==='vendor/lib/lib.py'));
  const workspace=await f.prepare('submodule-run');
  assert.equal(await f.git(path.join(workspace.root,'vendor/lib'),'rev-parse','HEAD'),f.pin);
  assert.equal(await fs.readFile(path.join(workspace.root,'vendor/lib/lib.py'),'utf8'),'VALUE = 1\n');
  assert.equal(await f.git(workspace.root,'status','--porcelain'),'');
  assert.equal(await fs.readFile(path.join(f.canonicalRoot,'.git/config'),'utf8'),configBefore,'shared repository configuration is unchanged');
 }finally{await f.cleanup();}
});

test('a pin missing from the local copy fails preparation with the command to fix it',async()=>{
 const f=await fixture();try{
  // Advance the pin to a commit that exists only in the (unreachable) upstream.
  const unknown='f'.repeat(40);
  await f.git(f.canonicalRoot,'update-index','--cacheinfo',`160000,${unknown},vendor/lib`);await f.git(f.canonicalRoot,'commit','-qm','Pin an unavailable commit');
  await assert.rejects(f.prepare('missing-pin'),/vendor\/lib is pinned at f{40}, but that commit is not in the canonical checkout's local copy\. Run `git submodule update --init -- vendor\/lib`/u);
 }finally{await f.cleanup();}
});

test('a canonical submodule checked out away from its pin is refused rather than copied',async()=>{
 const f=await fixture();try{
  await f.git(path.join(f.canonicalRoot,'vendor/lib'),'checkout','-q','main');
  await assert.rejects(f.prepare('drifted-submodule'),/Submodule source vendor\/lib\/lib\.py differs from its pinned commit/u);
 }finally{await f.cleanup();}
});
