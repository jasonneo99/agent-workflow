import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {generateKeyPairSync} from "node:crypto";
import {buildBundleManifest,bundleIntegrityRoots,compareBundleManifests,writeBundleManifest} from "./manifest.js";
import {publicKeyFingerprint,signBundleManifest,verifyBundle} from "../../bundle-trust/src/index.js";

async function fixture(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bundle-payload-test-'));
  await fs.mkdir(root+'/scripts');await fs.mkdir(root+'/skills');
  await fs.writeFile(root+'/package.json','{"version":"0.4.12"}');
  await fs.writeFile(root+'/dependency-record.json','{"synthetic-only":"1.0.0"}');
  await fs.writeFile(root+'/scripts/hello.mjs','export const greeting="hello";\n');
  await fs.writeFile(root+'/skills/SKILL.md','Return hello as text. No commands or authority.\n');
  return root;
}

test('explicit payload binds scripts, skills, dependency declarations, additions, removals and modes',async()=>{
  const root=await fixture();
  try{
    const options={integrityRoots:['scripts','skills','package.json','dependency-record.json']};
    const original=await buildBundleManifest(root,options);
    assert.deepEqual(compareBundleManifests(original,await buildBundleManifest(root,options)),[]);
    for(const file of ['scripts/hello.mjs','skills/SKILL.md','dependency-record.json']){
      const before=await fs.readFile(root+'/'+file);
      await fs.appendFile(root+'/'+file,'changed');
      assert.ok(compareBundleManifests(original,await buildBundleManifest(root,options)).length,file);
      await fs.writeFile(root+'/'+file,before);
    }
    await fs.writeFile(root+'/scripts/extra.mjs','export {};');
    assert.ok(compareBundleManifests(original,await buildBundleManifest(root,options)).length);
    await fs.unlink(root+'/scripts/extra.mjs');
    const stat=await fs.stat(root+'/scripts/hello.mjs');await fs.chmod(root+'/scripts/hello.mjs',(stat.mode&0o777)^0o100);
    assert.ok(compareBundleManifests(original,await buildBundleManifest(root,options)).length);
    await fs.chmod(root+'/scripts/hello.mjs',stat.mode&0o777);
    await fs.unlink(root+'/skills/SKILL.md');
    assert.ok(compareBundleManifests(original,await buildBundleManifest(root,options)).length);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('explicit payload rejects escaping roots, self-inclusion and symlink parents or leaves',async()=>{
  const root=await fixture();
  try{
    for(const name of ['../outside','/absolute','scripts/../package.json','scripts\\hello.mjs','.', 'scripts/','agent-workflow.bundle.json'])await assert.rejects(buildBundleManifest(root,{integrityRoots:[name]}),/Invalid payload/);
    await fs.symlink(root+'/skills',root+'/linked');
    await assert.rejects(buildBundleManifest(root,{integrityRoots:['linked/SKILL.md']}),/symbolic links/);
    await fs.symlink(root+'/dependency-record.json',root+'/scripts/link');
    await assert.rejects(buildBundleManifest(root,{integrityRoots:['scripts']}),/symbolic links/);
    assert.throws(()=>bundleIntegrityRoots({integrity:{scope:'unknown',roots:[]}} as any),/integrity scope/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('public bundle verifier honors signed payload roots and rejects a changed helper',async()=>{
  const root=await fixture(),prior=process.env.AGENTFLOW_BUNDLE_TRUST_STORE;
  try{
    const manifest=await buildBundleManifest(root,{integrityRoots:['scripts','skills','package.json','dependency-record.json']});
    await writeBundleManifest(root,manifest);
    const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'pem'}).toString();
    const signature=signBundleManifest({manifest,privateKey:keys.privateKey.export({type:'pkcs8',format:'pem'}).toString(),signerId:'synthetic-only'});
    await fs.writeFile(root+'/agent-workflow.bundle.sig.json',JSON.stringify(signature));
    process.env.AGENTFLOW_BUNDLE_TRUST_STORE=root+'/scratch-trust.json';
    await fs.writeFile(process.env.AGENTFLOW_BUNDLE_TRUST_STORE,JSON.stringify({schemaVersion:1,keys:[{fingerprint:publicKeyFingerprint(publicKey),publicKey,signerId:'synthetic-only',trustedAt:new Date().toISOString()}]}));
    const verified=await verifyBundle(root,'require');assert.equal(verified.trusted,true);assert.equal(verified.integrityScope,'explicit-payload-v1');assert.deepEqual(verified.integrityRoots,manifest.integrity?.roots);
    await fs.appendFile(root+'/scripts/hello.mjs','// changed\n');
    const result=await verifyBundle(root,'require');assert.equal(result.status,'modified');assert.equal(result.allowed,false);
  }finally{if(prior===undefined)delete process.env.AGENTFLOW_BUNDLE_TRUST_STORE;else process.env.AGENTFLOW_BUNDLE_TRUST_STORE=prior;await fs.rm(root,{recursive:true,force:true});}
});
