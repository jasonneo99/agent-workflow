import fs from "node:fs/promises";
import path from "node:path";
import {constants} from "node:fs";
import {buildBundleManifest,compareBundleManifests,writeBundleManifest} from "../../agent-registry/src/manifest.js";
import {buildBundleCompatibilityReport,signBundleManifest,verifyBundleSignature} from "./index.js";

const generated = new Set(["agent-workflow.bundle.json","agent-workflow.bundle.sig.json"]);

/** Stage reviewed package bytes. No installation, trust grant or publication. */
export async function prepareBundlePayload(input:{sourceDir:string;outputDir:string;files:string[];dependencyRecordPath:string;privateKeyPath:string;signerId:string}) {
  const source=await fs.realpath(input.sourceDir),requestedOutput=path.resolve(input.outputDir);
  const output=path.join(await fs.realpath(path.dirname(requestedOutput)),path.basename(requestedOutput));
  const relativeOutput=path.relative(source,output);
  if(!relativeOutput||(!relativeOutput.startsWith(`..${path.sep}`)&&relativeOutput!==".."&&!path.isAbsolute(relativeOutput)))throw new Error("Staging output must be outside the source package.");
  if(!input.signerId.trim()||!Array.isArray(input.files)||!input.files.includes("package.json")||input.files.length>10000)throw new Error("A bounded package inventory and signer are required.");
  const keyStat=await fs.stat(input.privateKeyPath);
  if(!keyStat.isFile())throw new Error("Signing key must be a regular file.");
  const files=[...new Set(input.files)].filter(file=>!generated.has(file)).sort();
  if(new Set(files.map(file=>file.toLowerCase())).size!==files.length)throw new Error("Package paths collide on case-insensitive filesystems.");
  const checked:Array<{relative:string;absolute:string;mode:number;dev:number;ino:number}>=[];
  for(const relative of files){
    if(!relative||path.isAbsolute(relative)||relative.includes("\\")||relative.split("/").some(p=>!p||p==="."||p==="..")||relative==="dependency-record.json")throw new Error("Invalid or reserved package inventory path.");
    const parts=relative.split("/");
    for(let i=1;i<=parts.length;i++){
      const stat=await fs.lstat(path.join(source,...parts.slice(0,i)));
      if(stat.isSymbolicLink())throw new Error("Package inventory refuses symbolic links.");
      if(i<parts.length&&!stat.isDirectory())throw new Error("Package inventory parent is not a directory.");
      if(i===parts.length){
        if(!stat.isFile()||stat.size>16*1024*1024)throw new Error("Package inventory requires bounded regular files.");
        if(stat.dev===keyStat.dev&&stat.ino===keyStat.ino)throw new Error("Signing key cannot be included in the package.");
        checked.push({relative,absolute:path.join(source,relative),mode:stat.mode&0o7777,dev:stat.dev,ino:stat.ino});
      }
    }
  }
  const pkg=JSON.parse(await fs.readFile(path.join(source,"package.json"),"utf8"));
  const dependencyStat=await fs.stat(input.dependencyRecordPath);
  if(!dependencyStat.isFile()||dependencyStat.size>16*1024*1024||(dependencyStat.dev===keyStat.dev&&dependencyStat.ino===keyStat.ino))throw new Error("Dependency record must be a bounded regular file distinct from the signing key.");
  const dependencyBytes=await fs.readFile(input.dependencyRecordPath);
  const dependency=JSON.parse(dependencyBytes.toString("utf8"));
  const lockedRoot=dependency.packages?.[""];
  if(![2,3].includes(dependency.lockfileVersion)||dependency.name!==pkg.name||dependency.version!==pkg.version||!lockedRoot||lockedRoot.version!==pkg.version)throw new Error("Dependency record must match the package name and version using a supported lock format.");
  for(const field of ["dependencies","devDependencies","optionalDependencies","peerDependencies"]){
    const declared=pkg[field]??{},locked=lockedRoot[field]??{};
    if(Array.isArray(declared)||Array.isArray(locked)||typeof declared!=="object"||typeof locked!=="object"||JSON.stringify(Object.entries(declared).sort())!==JSON.stringify(Object.entries(locked).sort()))throw new Error("Dependency record does not match package dependency declarations.");
  }
  // Exclusive creation protects prior artifacts and unrelated files.
  await fs.mkdir(output);
  const payload=path.join(output,"package");await fs.mkdir(payload);
  for(const file of checked){
    const destination=path.join(payload,file.relative);await fs.mkdir(path.dirname(destination),{recursive:true});
    const handle=await fs.open(file.absolute,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      const stat=await handle.stat();
      if(!stat.isFile()||stat.dev!==file.dev||stat.ino!==file.ino||stat.size>16*1024*1024||(stat.dev===keyStat.dev&&stat.ino===keyStat.ino))throw new Error("Package inventory changed during staging.");
      const bytes=await handle.readFile();if(bytes.length>16*1024*1024)throw new Error("Package file exceeded the staging limit.");
      await fs.writeFile(destination,bytes,{flag:"wx",mode:file.mode});
    }finally{await handle.close();}
  }
  await fs.writeFile(path.join(payload,"dependency-record.json"),dependencyBytes,{flag:"wx",mode:0o644});
  if(Array.isArray(pkg.files))pkg.files=[...new Set([...pkg.files,"dependency-record.json",...generated])];
  await fs.writeFile(path.join(payload,"package.json"),`${JSON.stringify(pkg,null,2)}\n`);
  const roots=(await fs.readdir(payload)).filter(file=>!generated.has(file)).sort();
  const manifest=await buildBundleManifest(payload,{integrityRoots:roots});await writeBundleManifest(payload,manifest);
  const signature=signBundleManifest({manifest,privateKey:await fs.readFile(input.privateKeyPath,"utf8"),signerId:input.signerId});
  await fs.writeFile(path.join(payload,"agent-workflow.bundle.sig.json"),`${JSON.stringify(signature,null,2)}\n`,{flag:"wx",mode:0o644});
  const actual=await buildBundleManifest(payload,{integrityRoots:roots});
  const compatible=buildBundleCompatibilityReport(manifest,{agentWorkflow:pkg.version}).compatible;
  const verification=verifyBundleSignature({manifest,signature,modified:compareBundleManifests(manifest,actual).length>0,compatible,policy:"require"});
  if(verification.status!=="valid-untrusted")throw new Error("Staged payload signature could not be validated.");
  return {payloadDir:payload,bundleVersion:manifest.bundle.version,manifestChecksum:manifest.checksum.value,fileCount:manifest.files.length,verification,authorityTransferred:false as const,published:false as const};
}
