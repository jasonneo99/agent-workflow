import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {projectConfigSchema} from '../../agent-registry/src/schemas.js';
import {admitManagedGitCommand} from './command-executor.js';

const project=projectConfigSchema.parse({project:{name:'Synthetic git -C admission'},actions:{allowed_commands:['git *'],blocked_commands:[],command_timeout_ms:5_000}});

async function checkout(t:test.TestContext){
  const parent=await fs.mkdtemp(path.join(os.tmpdir(),'git-scope-'));
  t.after(()=>fs.rm(parent,{recursive:true,force:true}));
  const cwd=path.join(parent,'checkout');
  await fs.mkdir(path.join(cwd,'vendor','lib'),{recursive:true});
  await fs.mkdir(path.join(parent,'outside'));
  await fs.symlink(path.join(parent,'outside'),path.join(cwd,'escape'));
  return {cwd,parent,admit:(commandLine:string)=>admitManagedGitCommand({commandLine,cwd,managedSource:true,project})};
}

test('git -C into a directory inside the checkout is admitted as a read', async t=>{
  const {admit}=await checkout(t);
  assert.deepEqual(await admit('git -C vendor/lib rev-parse HEAD'),{managedGitRead:true,executionArgv:['git','-C','vendor/lib','rev-parse','HEAD']});
  assert.deepEqual(await admit('git -C vendor/lib log -1'),{managedGitRead:true,executionArgv:['git','-C','vendor/lib','log','--no-ext-diff','--no-textconv','-1']});
  assert.deepEqual(await admit('git -C . status --porcelain'),{managedGitRead:true,executionArgv:['git','-C','.','status','--porcelain']});
});

test('git -C outside the checkout, through a symlink, or to a missing directory is refused', async t=>{
  const {admit,parent}=await checkout(t);
  await assert.rejects(admit('git -C .. rev-parse HEAD'),/cannot escape the owning checkout/u);
  await assert.rejects(admit(`git -C ${path.join(parent,'outside')} rev-parse HEAD`),/cannot escape the owning checkout/u);
  await assert.rejects(admit('git -C escape rev-parse HEAD'),/cannot escape the owning checkout/u);
  await assert.rejects(admit('git -C vendor/missing rev-parse HEAD'),/existing directory inside the owning checkout/u);
  await assert.rejects(admit('git -C'),/directory inside the owning checkout/u);
});

test('git -C never admits a write or an option-smuggled subcommand', async t=>{
  const {admit}=await checkout(t);
  for(const commandLine of ['git -C vendor/lib commit -m x','git -C vendor/lib checkout main','git -C vendor/lib -C .. status','git -C vendor/lib -c core.pager=x log','git -C vendor/lib reset --hard'])
    await assert.rejects(admit(commandLine),/Source-control mutations are owned by the prepared runtime/u,commandLine);
  await assert.rejects(admit('git -C vendor/lib hash-object README.md'),/does not accept -C/u);
  await assert.rejects(admit('git -C . diff-tree --no-commit-id --name-status -r HEAD'),/diff-tree only in its reviewed form/u);
  await assert.rejects(admit('git -C vendor/lib diff --output=/tmp/x'),/cannot escape the owning checkout or invoke external tools/u);
});

test('git grep and git submodule status are admitted as reads; pager, pattern-file and other submodule forms are refused', async t=>{
  const {admit}=await checkout(t);
  assert.deepEqual(await admit('git grep -n -e needle -- vendor'),{managedGitRead:true,executionArgv:['git','grep','-n','-e','needle','--','vendor']});
  assert.deepEqual(await admit('git -C vendor/lib grep -n needle'),{managedGitRead:true,executionArgv:['git','-C','vendor/lib','grep','-n','needle']});
  assert.deepEqual(await admit('git submodule status vendor/lib'),{managedGitRead:true,executionArgv:['git','submodule','status','vendor/lib']});
  for(const commandLine of ['git grep -O needle','git grep -nOvim needle','git grep --open-files-in-pager=vim needle','git grep -f patterns.txt','git grep --file=patterns.txt'])
    await assert.rejects(admit(commandLine),/pager or editor or read patterns from a file/u,commandLine);
  for(const commandLine of ['git grep --textconv needle','git grep --no-index needle','git grep needle ../outside'])
    await assert.rejects(admit(commandLine),/cannot escape the owning checkout or invoke external tools/u,commandLine);
  for(const commandLine of ['git submodule update --init','git submodule foreach ls','git submodule sync','git submodule'])
    await assert.rejects(admit(commandLine),/Source-control mutations are owned by the prepared runtime/u,commandLine);
});
