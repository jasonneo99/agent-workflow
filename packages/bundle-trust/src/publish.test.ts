import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {parse} from 'yaml';
import {prepareBundlePayload} from './stage.js';
import {verifyPublishPayload} from './publish.js';
import {verifyBundle} from './index.js';

const repo=process.cwd(),hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
// Use the checkout's build when there is one; a fresh checkout or a run's test
// container has none, so build once into a temporary directory.
let temporaryBuild:Promise<string>|undefined;
after(async()=>{if(temporaryBuild)await fs.rm(path.dirname(await temporaryBuild),{recursive:true,force:true});});
async function builtDist():Promise<string>{
 if(await fs.access(repo+'/dist/packages/bundle-trust/src/publish.js').then(()=>true,()=>false))return repo+'/dist';
 return temporaryBuild??=(async()=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'synthetic-dist-')));
  await fs.writeFile(root+'/package.json','{"type":"module"}');await fs.symlink(repo+'/node_modules',root+'/node_modules');
  // Only the verifier and what it imports; type checking has its own command.
  const config=root+'/tsconfig.json';await fs.writeFile(config,JSON.stringify({extends:repo+'/tsconfig.json',compilerOptions:{rootDir:repo,outDir:root+'/dist',noCheck:true,types:['node'],typeRoots:[repo+'/node_modules/@types']},include:[],files:[repo+'/packages/bundle-trust/src/publish.ts']}));
  execFileSync(process.execPath,[repo+'/node_modules/typescript/bin/tsc','-p',config],{cwd:repo,stdio:'pipe'});
  return root+'/dist';
 })();
}
async function fixture(){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'synthetic-publish-'))),source=root+'/source';
 await fs.mkdir(source+'/scripts',{recursive:true});await fs.mkdir(source+'/skills');
 const pkg={name:'@example/synthetic',version:'0.4.12',files:['scripts','skills','agent-workflow.bundle.json'],scripts:{prepack:'node scripts/canary.mjs'},dependencies:{}};
 await fs.writeFile(source+'/package.json',JSON.stringify(pkg));await fs.writeFile(source+'/scripts/canary.mjs','import fs from "node:fs";fs.writeFileSync("EXECUTED","unexpected");');await fs.writeFile(source+'/skills/SKILL.md','Return hello. No execution authority.');
 for(const f of ['verify-release-archive.mjs','unpack-release-archive.py'])await fs.copyFile(repo+'/scripts/'+f,source+'/scripts/'+f);
 // The verification program is trusted tooling; the candidate never supplies it.
 await fs.symlink(await builtDist(),source+'/dist');
 await fs.writeFile(source+'/package-lock.json',JSON.stringify({name:pkg.name,version:pkg.version,lockfileVersion:3,packages:{'':{...pkg}}}));
 const pair=generateKeyPairSync('ed25519'),key=root+'/key.pem';await fs.writeFile(key,pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
 const sourceFiles=['package.json','scripts/canary.mjs','scripts/verify-release-archive.mjs','scripts/unpack-release-archive.py','skills/SKILL.md'];
 const staged=await prepareBundlePayload({sourceDir:source,outputDir:root+'/stage',files:sourceFiles,dependencyRecordPath:source+'/package-lock.json',privateKeyPath:key,signerId:'synthetic'});
 await fs.copyFile(staged.payloadDir+'/agent-workflow.bundle.sig.json',source+'/agent-workflow.bundle.sig.json');
 const packed=JSON.parse(execFileSync('npm',['pack','--offline','--ignore-scripts','--json','--pack-destination',root],{cwd:staged.payloadDir,encoding:'utf8',stdio:['ignore','pipe','pipe']}))[0];
 const archive=root+'/'+packed.filename,archiveFiles=[...sourceFiles,'dependency-record.json','agent-workflow.bundle.json','agent-workflow.bundle.sig.json'];
 const input={sourceDir:source,payloadDir:staged.payloadDir,sourceFiles,archiveFiles};
 return {root,source,archive,staged,input};
}

test('release payload verifies exact source, full integrity and pinned signer without runtime trust',async()=>{
 const f=await fixture();try{
  const result=await verifyPublishPayload(f.input);assert.equal(result.signatureVerified,true);assert.equal(result.authorityTransferred,false);
  assert.equal((await verifyBundle(f.staged.payloadDir,'require')).allowed,false);
  for(const file of ['scripts/canary.mjs','dependency-record.json']){
   const target=f.staged.payloadDir+'/'+file,before=await fs.readFile(target);await fs.appendFile(target,'tampered');await assert.rejects(verifyPublishPayload(f.input));await fs.writeFile(target,before);
  }
  await fs.appendFile(f.source+'/scripts/canary.mjs','// changed source');await assert.rejects(verifyPublishPayload(f.input),/checked-out/);
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('release payload rejects missing inventory, legacy scope, changed identity and another signer',async()=>{
 const f=await fixture();try{
  await assert.rejects(verifyPublishPayload({...f.input,archiveFiles:f.input.archiveFiles.slice(1)}),/inventory/);
  await assert.rejects(verifyPublishPayload({...f.input,archiveFiles:[...f.input.archiveFiles,'extra']}),/inventory/);
  const manifest=f.staged.payloadDir+'/agent-workflow.bundle.json',bytes=await fs.readFile(manifest),m=JSON.parse(bytes.toString());delete m.integrity;await fs.writeFile(manifest,JSON.stringify(m));await assert.rejects(verifyPublishPayload(f.input),/definitions-only/);await fs.writeFile(manifest,bytes);
  const metadata=f.staged.payloadDir+'/package.json',original=await fs.readFile(metadata),p=JSON.parse(original.toString());p.version='9.9.9';await fs.writeFile(metadata,JSON.stringify(p));await assert.rejects(verifyPublishPayload(f.input),/identity/);await fs.writeFile(metadata,original);
  const pin=f.source+'/agent-workflow.bundle.sig.json',v=JSON.parse(await fs.readFile(pin,'utf8'));v.signer.id='other';await fs.writeFile(pin,JSON.stringify(v));await assert.rejects(verifyPublishPayload(f.input),/signer/);
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

// The release script unpacks with Python's extraction filter (3.12, or a patched
// 3.11). Do not loosen the script for an older Python; say why this cannot run.
const pythonFilters=(()=>{try{execFileSync('python3',['-c','import tarfile;tarfile.data_filter'],{stdio:'ignore'});return true;}catch{return false;}})();
test('actual workflow download and publish steps preserve the verified archive; external effects are synthetic',{skip:pythonFilters?false:'python3 here has no tarfile extraction filter, which the release script requires'},async()=>{
 const f=await fixture();try{
  const npm=execFileSync('which',['npm'],{encoding:'utf8'}).trim();await fs.mkdir(f.root+'/bin');await fs.mkdir(f.root+'/runner');
  await fs.writeFile(f.root+'/bin/gh',`#!${process.execPath}\nimport fs from 'node:fs';import path from 'node:path';const a=process.argv.slice(2);if(a[0]!=='release'||a[1]!=='download'||a[a.indexOf('--repo')+1]!=='example/widgets'||a[2]!=='v0.4.12')throw Error('Unexpected download');const d=a[a.indexOf('--dir')+1];fs.mkdirSync(d,{recursive:true});fs.copyFileSync(process.env.SYNTHETIC_ARCHIVE,path.join(d,a[a.indexOf('--pattern')+1]));\n`,{mode:0o700});
  await fs.writeFile(f.root+'/bin/npm',`#!${process.execPath}\nimport fs from 'node:fs';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';const a=process.argv.slice(2);if(a[0]==='publish'){if(!a.includes('--ignore-scripts')||!a.includes('--provenance'))throw Error('Unsafe publish');fs.writeFileSync(process.env.SYNTHETIC_PUBLISH,JSON.stringify({sha256:createHash('sha256').update(fs.readFileSync(a[1])).digest('hex'),args:a}));}else{const r=spawnSync(${JSON.stringify(npm)},a,{stdio:'inherit'});process.exit(r.status??1);}\n`,{mode:0o700});
  const workflow=parse(await fs.readFile(repo+'/.github/workflows/publish.yml','utf8'));
  const env={...process.env,PATH:f.root+'/bin:'+process.env.PATH,RUNNER_TEMP:f.root+'/runner',RELEASE_TAG:'v0.4.12',GITHUB_REPOSITORY:'example/widgets',GH_TOKEN:'synthetic',SYNTHETIC_ARCHIVE:f.archive,SYNTHETIC_PUBLISH:f.root+'/published.json'};
  for(const name of ['Download reviewed signed archive','Publish exact verified archive']){
   const step=workflow.jobs.publish.steps.find((s:any)=>s.name===name);assert.ok(step);execFileSync('bash',['-e','-o','pipefail','-c',step.run],{cwd:f.source,env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  }
  const result=JSON.parse(await fs.readFile(f.root+'/published.json','utf8'));assert.equal(result.sha256,hash(await fs.readFile(f.archive)));await assert.rejects(fs.access(f.source+'/EXECUTED'));
  // Changing the verified bytes stops publication before the synthetic npm call.
  await fs.chmod(f.root+'/runner/verified-release.tgz',0o644);await fs.appendFile(f.root+'/runner/verified-release.tgz','tamper');await fs.unlink(f.root+'/published.json');
  const publish=workflow.jobs.publish.steps.find((s:any)=>s.name==='Publish exact verified archive');assert.throws(()=>execFileSync('bash',['-e','-o','pipefail','-c',publish.run],{cwd:f.source,env,stdio:'pipe'}));await assert.rejects(fs.access(f.root+'/published.json'));
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('archive extraction rejects traversal, links, duplicates and appended payloads before writes',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'synthetic-tar-'));try{
  const script=`import tarfile,io,gzip,pathlib,sys\nr=pathlib.Path(sys.argv[1])\nfor mode in ['traversal','link','duplicate','appended']:\n b=io.BytesIO()\n with tarfile.open(fileobj=b,mode='w') as t:\n  names=['package/../escape'] if mode=='traversal' else ['package/a','package/a'] if mode=='duplicate' else ['package/a']\n  for n in names:\n   i=tarfile.TarInfo(n)\n   if mode=='link':i.type=tarfile.SYMTYPE;i.linkname='/tmp/outside'\n   else:i.size=1\n   t.addfile(i,io.BytesIO(b'x'))\n data=gzip.compress(b.getvalue())\n if mode=='appended':data+=gzip.compress(b.getvalue())\n (r/(mode+'.tgz')).write_bytes(data)\n`;
  execFileSync('python3',['-c',script,root]);
  for(const mode of ['traversal','link','duplicate','appended']){const output=root+'/'+mode;assert.throws(()=>execFileSync('python3',[repo+'/scripts/unpack-release-archive.py',root+'/'+mode+'.tgz',output],{stdio:'pipe'}));await assert.rejects(fs.access(output));}
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
