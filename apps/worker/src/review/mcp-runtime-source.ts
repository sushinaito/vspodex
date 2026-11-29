import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,isAbsolute,join,resolve,sep} from 'node:path';
import type {ReviewerEventSource} from './mcp-reviewer-events';

export interface NativeMcpBuildIdentity {commit:string|null;dirty:boolean|null;}
export const NATIVE_MCP_RUNTIME_PIN='9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279';
const release='docs/automations/grok-second-pass/releases/'+NATIVE_MCP_RUNTIME_PIN;
const files=['README.md','FAILURE-MODES.md','TRANSPORT-PARITY.md','OPERATIONS.md','SCHEMA.json','SWEEP.md','BATCH-LIVE.md',
 'client/automation-review-postgres-client.mjs','client/automation-review-output.mjs','evidence/capture-frame.mjs','evidence/coverage.mjs','evidence/daily-sync.mjs'] as const;
const bootstrap=['scripts/automation-chatgpt-review-mcp.mjs','scripts/automation-chatgpt-review-https.mjs','scripts/automation-review-runtime.mjs','scripts/automation-review-output.mjs'] as const;
const maximumFile=131072,maximumTotal=524288;
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function unavailable():never{throw new Error('Native reviewer source unavailable');}
function parents(path:string):void{
 for(let current=dirname(path);;current=dirname(current)){
  const stat=fs.lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())unavailable();
  if(current===dirname(current))break;
 }
}
function same(before:fs.Stats,after:fs.Stats):boolean{
 return before.dev===after.dev&&before.ino===after.ino&&before.size===after.size&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs;
}

/** Trusted startup only. Fixed local source closure, no network/Git/ENV path
 * selector. Runtime build identity and this file's artifact are trusted server
 * setup inputs; the four-file digest must match the Work transfer receipt.
 */
export function loadNativeMcpRuntimeSource(root:string,identity:NativeMcpBuildIdentity):Readonly<ReviewerEventSource>{
 try{
  const commit=identity?.commit;
  if(!identity||typeof commit!=='string'||!/^[0-9a-f]{40}$/.test(commit)||identity.dirty!==false||
   typeof root!=='string'||!isAbsolute(root)||resolve(root)!==root||root.split(sep).includes('..'))unavailable();
  parents(join(root,'selected-source'));const directory=fs.lstatSync(root);
  if(!directory.isDirectory()||directory.isSymbolicLink()||fs.realpathSync(root)!==root)unavailable();
  let total=0;
  const read=(name:string):Buffer=>{
   const path=join(root,name);parents(path);const before=fs.lstatSync(path);
   if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||!Number.isSafeInteger(before.size)||before.size<1||before.size>maximumFile)unavailable();
   total+=before.size;if(total>maximumTotal)unavailable();
   const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
   try{
    const opened=fs.fstatSync(fd);if(!opened.isFile()||opened.nlink!==1||!same(before,opened))unavailable();
    // Never read toEOF: growth is detected with at most one extra byte.
    const buffer=Buffer.alloc(opened.size+1);let count=0;
    while(count<buffer.length){const size=fs.readSync(fd,buffer,count,buffer.length-count,count);if(size===0)break;count+=size;}
    const after=fs.fstatSync(fd);if(count!==opened.size||!same(opened,after)||!same(before,fs.lstatSync(path)))unavailable();
    parents(path);return buffer.subarray(0,count);
   }finally{fs.closeSync(fd);}
  };
  const bytes=read(release+'/runtime-manifest.json');if(sha(bytes)!==NATIVE_MCP_RUNTIME_PIN)unavailable();
  const manifest:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)||Object.keys(manifest).join(',')!=='protocol,files')unavailable();
  const value=manifest as {protocol:unknown;files:unknown};
  if(value.protocol!=='tsukimi-review-runtime/postgres-https-v1'||!value.files||typeof value.files!=='object'||Array.isArray(value.files)||
   JSON.stringify(Object.keys(value.files))!==JSON.stringify(files))unavailable();
  const hashes=value.files as Record<string,unknown>;
  for(const name of files){if(typeof hashes[name]!=='string'||!/^[0-9a-f]{64}$/.test(hashes[name])||sha(read(release+'/'+name))!==hashes[name])unavailable();}
  const closure=bootstrap.map(path=>[path,sha(read(path))]);
  return Object.freeze({commit,runtimeManifestSha256:NATIVE_MCP_RUNTIME_PIN,bootstrapSha256:sha(JSON.stringify(closure))});
 }catch{return unavailable();}
}
