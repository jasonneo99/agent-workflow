import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildBundleManifest,bundleIntegrityRoots,compareBundleManifests} from '../../agent-registry/src/manifest.js';
import {buildBundleCompatibilityReport,publicKeyFingerprint,verifyBundleSignature} from './index.js';

const generated=['agent-workflow.bundle.json','agent-workflow.bundle.sig.json'];
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

/** Verify data only. Never import candidate code or grant runtime trust. */
export async function verifyPublishPayload(input:{sourceDir:string;payloadDir:string;sourceFiles:string[];archiveFiles:string[]}) {
 const source=await fs.realpath(input.sourceDir),payload=await fs.realpath(input.payloadDir);
 const read=(root:string,file:string)=>fs.readFile(path.join(root,file));
 const manifest=JSON.parse((await read(payload,generated[0]!)).toString());
 if(manifest.integrity?.scope!=='explicit-payload-v1')throw Error('Publishing requires full payload integrity, not definitions-only trust.');
 const pkg=JSON.parse((await read(source,'package.json')).toString());
 const candidate=JSON.parse((await read(payload,'package.json')).toString());
 if(candidate.name!==pkg.name||candidate.version!==pkg.version)throw Error('Release package identity differs from the checked-out version.');
 const expected=new Set([...input.sourceFiles.filter(f=>!generated.includes(f)),'dependency-record.json']);
 const actual=new Set(input.archiveFiles);
 if(actual.size!==input.archiveFiles.length||actual.size!==expected.size+2||[...actual].some(f=>!expected.has(f)&&!generated.includes(f))||[...expected,...generated].some(f=>!actual.has(f)))throw Error('Release archive inventory differs from the reviewed source package.');
 const actualManifest=await buildBundleManifest(payload,{integrityRoots:bundleIntegrityRoots(manifest)});
 if(compareBundleManifests(manifest,actualManifest).length)throw Error('Release payload differs from its signed manifest.');
 if(new Set(manifest.files.map((f:any)=>f.path)).size!==expected.size||manifest.files.some((f:any)=>!expected.has(f.path)))throw Error('Signed manifest does not cover the complete release inventory.');
 const metadata={...pkg};
 if(Array.isArray(metadata.files))metadata.files=[...new Set([...metadata.files,'dependency-record.json',...generated])];
 const expectedMetadata=Buffer.from(JSON.stringify(metadata,null,2)+'\n');
 for(const entry of manifest.files){
  if(typeof entry.path!=='string'||path.isAbsolute(entry.path)||entry.path.includes('\\')||entry.path.split('/').some((s:string)=>!s||s==='.'||s==='..'))throw Error('Unsafe release payload path.');
  let bytes:Buffer,mode:number;
  if(entry.path==='package.json'){bytes=expectedMetadata;mode=0o644;}
  else {
   const file=entry.path==='dependency-record.json'?'package-lock.json':entry.path;
   const absolute=path.join(source,file),resolved=await fs.realpath(absolute);
   if(!resolved.startsWith(source+path.sep)||(await fs.lstat(absolute)).isSymbolicLink())throw Error('Release source path escapes its checkout.');
   bytes=await fs.readFile(absolute);mode=entry.path==='dependency-record.json'?0o644:(await fs.stat(absolute)).mode&0o7777;
  }
  if(hash(bytes)!==entry.checksum||mode!==entry.mode)throw Error('Release artifact differs from the checked-out source/build: '+entry.path);
 }
 const pin=JSON.parse((await read(source,generated[1]!)).toString()).signer;
 const signature=JSON.parse((await read(payload,generated[1]!)).toString());
 if(!pin||publicKeyFingerprint(pin.publicKey)!==pin.keyFingerprint||signature.signer.id!==pin.id||signature.signer.keyFingerprint!==pin.keyFingerprint)throw Error('Release signer differs from the reviewed checkout pin.');
 const verification=verifyBundleSignature({manifest,signature,modified:false,compatible:buildBundleCompatibilityReport(manifest,{agentWorkflow:pkg.version}).compatible,policy:'require',trustStore:{schemaVersion:1,keys:[{fingerprint:pin.keyFingerprint,publicKey:pin.publicKey,signerId:pin.id,trustedAt:new Date().toISOString()}]}});
 if(!verification.allowed||verification.status!=='trusted')throw Error('Release signature is not valid for the reviewed signer.');
 return {packageName:pkg.name,version:pkg.version,manifestChecksum:manifest.checksum.value,signerFingerprint:pin.keyFingerprint,fileCount:expected.size,signatureVerified:true,authorityTransferred:false};
}
