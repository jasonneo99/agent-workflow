#!/usr/bin/env node
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {verifyPublishPayload} from '../dist/packages/bundle-trust/src/publish.js';

const options=new Map();
for(let i=2;i<process.argv.length;i+=2){const name=process.argv[i],value=process.argv[i+1];if(!['--archive','--source','--verified-archive','--report'].includes(name)||!value||value.startsWith('--')||options.has(name))throw Error('Invalid release verification arguments');options.set(name,value);}
for(const name of ['--archive','--source','--verified-archive','--report'])if(!options.has(name))throw Error('Missing '+name);
const source=await fs.realpath(options.get('--source'));
const handle=await fs.open(options.get('--archive'),constants.O_RDONLY|constants.O_NOFOLLOW);
let bytes;
try{const stat=await handle.stat();if(!stat.isFile()||stat.size>64*1024*1024)throw Error('Invalid release archive');bytes=await handle.readFile();if(bytes.length>64*1024*1024)throw Error('Archive grew beyond bound');}finally{await handle.close();}
const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'agentflow-publish-verify-'));
try{
 const archive=path.join(temporary,'input.tgz');await fs.writeFile(archive,bytes,{flag:'wx',mode:0o600});
 const unpack=fileURLToPath(new URL('./unpack-release-archive.py',import.meta.url));
 const inventory=JSON.parse(execFileSync('python3',[unpack,archive,path.join(temporary,'unpacked')],{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024}));
 const packed=JSON.parse(execFileSync('npm',['pack','--dry-run','--offline','--ignore-scripts','--json'],{cwd:source,encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024}))[0];
 const verification=await verifyPublishPayload({sourceDir:source,payloadDir:path.join(temporary,'unpacked/package'),sourceFiles:packed.files.map(file=>file.path),archiveFiles:inventory.files});
 const verifiedArchive=path.resolve(options.get('--verified-archive'));
 await fs.writeFile(verifiedArchive,bytes,{flag:'wx',mode:0o444});
 const report={...verification,verifiedArchive,archiveSha256:createHash('sha256').update(bytes).digest('hex'),published:false};
 await fs.writeFile(options.get('--report'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(JSON.stringify(report));
}finally{await fs.rm(temporary,{recursive:true,force:true});}
