import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {generateKeyPairSync} from "node:crypto";
import {execFileSync} from "node:child_process";
import {prepareBundlePayload} from "./stage.js";
import {verifyBundle} from "./index.js";
import {Command} from "commander";
import {registerBundleCommands} from "../../../apps/cli/src/commands/bundle.js";

async function fixture(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bundle-stage-test-')),source=root+'/source';await fs.mkdir(source);await fs.mkdir(source+'/scripts');await fs.mkdir(source+'/skills');
  await fs.writeFile(source+'/package.json',JSON.stringify({name:'synthetic-bundle',version:'0.4.12',files:['scripts','skills','agent-workflow.bundle.json'],bin:{'synthetic-cli':'scripts/canary.mjs'},scripts:{prepack:'node scripts/canary.mjs'},dependencies:{}}));
  await fs.writeFile(source+'/scripts/canary.mjs','import fs from "node:fs";fs.writeFileSync("executed.txt","unexpected");');
  await fs.writeFile(source+'/skills/SKILL.md','Return hello as text. No execution permission.');
  await fs.writeFile(source+'/package-lock.json',JSON.stringify({name:'synthetic-bundle',version:'0.4.12',lockfileVersion:3,packages:{'':{name:'synthetic-bundle',version:'0.4.12',dependencies:{}}}}));
  const keys=generateKeyPairSync('ed25519'),privateKeyPath=root+'/key.pem';await fs.writeFile(privateKeyPath,keys.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  return {root,source,privateKeyPath,input:{sourceDir:source,outputDir:root+'/output',files:['package.json','scripts/canary.mjs','skills/SKILL.md'],dependencyRecordPath:source+'/package-lock.json',privateKeyPath,signerId:'synthetic-only'}};
}

test('staging signs selected payload and matching dependency record without trust or lifecycle execution',async()=>{
  const f=await fixture();try{
    const result=await prepareBundlePayload(f.input);assert.equal(result.verification.status,'valid-untrusted');assert.equal(result.verification.allowed,false);assert.equal(result.authorityTransferred,false);assert.equal(result.published,false);
    assert.ok((await fs.readFile(result.payloadDir+'/dependency-record.json')).equals(await fs.readFile(f.input.dependencyRecordPath)));
    await fs.writeFile(f.root+'/user.npmrc','');await fs.writeFile(f.root+'/global.npmrc','');
    const packed=JSON.parse(execFileSync('npm',['pack','--offline','--ignore-scripts','--json','--cache',f.root+'/cache','--userconfig',f.root+'/user.npmrc','--globalconfig',f.root+'/global.npmrc','--pack-destination',f.root],{cwd:result.payloadDir,encoding:'utf8',env:{PATH:process.env.PATH,HOME:f.root,LANG:'C'},stdio:['ignore','pipe','pipe']}))[0];
    const destination=f.root+'/recipient';await fs.mkdir(destination);execFileSync('tar',['-xzf',f.root+'/'+packed.filename,'-C',destination]);
    const verification=await verifyBundle(destination+'/package','require');assert.equal(verification.status,'valid-untrusted');assert.equal(verification.allowed,false);assert.equal(verification.integrityScope,'explicit-payload-v1');
    await assert.rejects(fs.access(result.payloadDir+'/executed.txt'));await assert.rejects(fs.access(destination+'/package/key.pem'));
    await fs.appendFile(destination+'/package/scripts/canary.mjs','// changed');assert.equal((await verifyBundle(destination+'/package','require')).status,'modified');
  }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('staging rejects escaping or symlinked inventory, signing-key inclusion and mismatched dependency record',async()=>{
  const f=await fixture();try{
    await assert.rejects(prepareBundlePayload({...f.input,files:['package.json','../outside']}),/Invalid/);
    await fs.symlink(f.source+'/skills',f.source+'/link');await assert.rejects(prepareBundlePayload({...f.input,files:['package.json','link/SKILL.md']}),/symbolic links/);
    await fs.link(f.privateKeyPath,f.source+'/alias.pem');await assert.rejects(prepareBundlePayload({...f.input,files:['package.json','alias.pem']}),/Signing key/);
    const originalRecord=await fs.readFile(f.input.dependencyRecordPath);
    await fs.writeFile(f.input.dependencyRecordPath,'{"name":"other","version":"0.4.12","lockfileVersion":3}');await assert.rejects(prepareBundlePayload(f.input),/must match/);
    await fs.writeFile(f.input.dependencyRecordPath,originalRecord);
    const pkg=JSON.parse(await fs.readFile(f.source+'/package.json','utf8'));pkg.dependencies={'synthetic-unreviewed':'^1.0.0'};await fs.writeFile(f.source+'/package.json',JSON.stringify(pkg));
    await assert.rejects(prepareBundlePayload(f.input),/dependency declarations/);
    await assert.rejects(fs.access(f.input.outputDir));
  }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('staging preserves existing outputs and rejects an output parent aliased inside source',async()=>{
  const f=await fixture();try{
    await fs.mkdir(f.input.outputDir);await fs.writeFile(f.input.outputDir+'/keep','unchanged');await assert.rejects(prepareBundlePayload(f.input),/EEXIST/);assert.equal(await fs.readFile(f.input.outputDir+'/keep','utf8'),'unchanged');
    await fs.symlink(f.source,f.root+'/source-alias');await assert.rejects(prepareBundlePayload({...f.input,outputDir:f.root+'/source-alias/generated'}),/outside/);
  }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('bundle-stage CLI uses offline inventory and produces an untrusted staged payload only',async()=>{
  const f=await fixture(),originalLog=console.log;const lines:string[]=[];
  try{
    const program=new Command();registerBundleCommands(program,{rootDir:f.source} as any);console.log=(value:unknown)=>{lines.push(String(value));};
    await program.parseAsync(['node','fixture','bundle-stage','--out',f.input.outputDir,'--private-key',f.privateKeyPath,'--signer','synthetic-only']);
    const result=JSON.parse(lines.at(-1)!);assert.equal(result.verification.status,'valid-untrusted');assert.equal(result.authorityTransferred,false);assert.equal(result.published,false);
    await assert.rejects(fs.access(f.source+'/executed.txt'));assert.equal(await fs.readFile(result.payloadDir+'/skills/SKILL.md','utf8'),'Return hello as text. No execution permission.');
  }finally{console.log=originalLog;await fs.rm(f.root,{recursive:true,force:true});}
});
