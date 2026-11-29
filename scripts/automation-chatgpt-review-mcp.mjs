#!/usr/bin/env node
// Finite native-tool startup adapter. No network client, OAuth token, schedule
// or long-lived daemon; original frozen runtime and startup guards are reused.
import {readSync,writeFileSync,lstatSync,realpathSync,openSync,closeSync,constants,fstatSync} from 'node:fs';
import {join,isAbsolute,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {runHttpsReview,HttpsReviewDriverError} from './automation-chatgpt-review-https.mjs';
import {writeReviewOutput} from './automation-review-output.mjs';

const PROTOCOL='tsukimi-chatgpt-review-driver/native-mcp-v1';
const authorities=new WeakMap();
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const exact=(value,fields)=>object(value)&&Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key));
const fail=(code,outcome='not_attempted')=>{throw new HttpsReviewDriverError(code,{outcome});};
const overlay=`Native managed MCP transport
OAuth credentials stay in ChatGPT's connected tool service. Never export a token/client secret, set gateway URLs/tokens in shell, or invoke the static HTTPS client. The same twelve frozen files, original schemas and evidence helpers remain authoritative. This versioned overlay replaces only their request transport with the connected role's named review_* MCP tools.
The startup adapter has already called review_capabilities once and exactly one review_claim_ready or review_scope. Keep its exact owner_id/run_id, complete scope and fixed deadline. Do not repeat startup, create another UUID/run, renew or retry an uncertain call. For every subsequent original operation use its corresponding review_<operation> native tool, with the same original arguments minus protocol/operation; include the exact original owner/run IDs. Never use arbitrary SQL, change role, broaden scope or synthesize a tool response. Write/readback, independent evidence, original one-attempt frame helper and full coverage/false-finish requirements all remain. A transferred tool result is not independent proof of an actual tool call; retain the real native tool receipt. No extra process waits between scheduled events.`;

/** Explicit trusted managed-tool callback. It receives no environment/token.
 * Source/probe injections retain the original driver's owned-test API; CLI
 * uses only the published source/pin and real bounded version probes. */
export async function runNativeMcpReview({invokeTool,...options}={}){
  if(options.action!=='preflight'&&typeof invokeTool!=='function')fail('managed_mcp_unavailable');
  const environment=Object.fromEntries(['PATH','HOME','LANG','LC_ALL','LC_CTYPE','TZ','SYSTEMROOT','TMPDIR','REVIEW_MODE'].filter(key=>typeof (options.environment??process.env)[key]==='string').map(key=>[key,(options.environment??process.env)[key]]));
  let authority;
  const request=async(bytes,settings)=>{
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    const {protocol,operation,...args}=value;
    if(protocol!==(options.mode==='batch'?'tsukimi-cursor-review/v1':'tsukimi-scheduled-review/v1')||
      !['capabilities',options.mode==='batch'?'claim_ready':'scope'].includes(operation))fail('managed_mcp_sequence_invalid');
    // Retain the driver's generated authority by value before handing arguments
    // to the managed callback. Quiet unavailable output must not expose it.
    if(operation!=='capabilities')authority=options.mode==='batch'?{owner_id:args.owner_id}:{run_id:args.run_id};
    // Passing a timeout option is not a timeout. Bound even a callback that
    // ignores cancellation; an uncertain scope/claim keeps its original UUID.
    const controller=new AbortController();let timer,result,timedOut=false;
    const cancel=()=>controller.abort();
    const aborted=()=>fail(timedOut?'managed_mcp_timeout':'managed_mcp_cancelled','unknown');
    try{
      const failure=new Promise((_resolve,reject)=>{
        controller.signal.addEventListener('abort',()=>{try{aborted();}catch(error){reject(error);}},{once:true});
      });
      settings.signal?.addEventListener('abort',cancel,{once:true});
      if(settings.signal?.aborted)cancel();
      timer=setTimeout(()=>{timedOut=true;controller.abort();},settings.deadlineMs);
      result=await Promise.race([failure,Promise.resolve().then(()=>{
        if(controller.signal.aborted)aborted();
        return invokeTool('review_'+operation,args,{deadlineMs:settings.deadlineMs,signal:controller.signal});
      })]);
    }finally{if(timer)clearTimeout(timer);settings.signal?.removeEventListener('abort',cancel);}
    if(!object(result)||result.isError===true||result.resultType!==undefined&&result.resultType!=='complete'||
      !exact(result.structuredContent,['protocol','result']))fail('managed_mcp_response_invalid','unknown');
    return JSON.stringify(result.structuredContent);
  };
  const result=await runHttpsReview({...options,runtime:'native-work',environment,request});
  const receipt={...result,protocol:PROTOCOL,transport:'managed_mcp',...(result.instructions?{instructions:overlay+'\n\n'+result.instructions+'\n\n'+overlay}:{})};
  if(Buffer.byteLength(JSON.stringify(receipt))>262144)throw new HttpsReviewDriverError('instructions_limit',{outcome:authority||result.gateway_verified?'unknown':'not_attempted',...authority});
  if(authority)authorities.set(receipt,authority);
  return receipt;
}

/** Owned run-local rendezvous for an assistant's native MCP calls. At most2
 * original startup requests,20s each; no cadence waiting or HTTP fallback.
 * The native assistant writes exact genuine tool results to response_path. */
export function createNativeMcpIpc({directory,mode,stdout=process.stdout}={}){
  if(!['batch','scheduled'].includes(mode)||!isAbsolute(directory??''))fail('managed_mcp_configuration_invalid');
  const stat=lstatSync(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||realpathSync(directory)!==resolve(directory)||
    typeof process.getuid==='function'&&stat.uid!==process.getuid())fail('managed_mcp_configuration_invalid');
  let lock;
  try{lock=openSync(join(directory,'startup.json'),constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
    writeFileSync(lock,JSON.stringify({protocol:'tsukimi-native-mcp-ipc/v1',mode,maximum_requests:2,deadline_ms:20000})+'\n');}
  catch{fail('managed_mcp_already_started');}finally{if(lock!==undefined)closeSync(lock);}
  let phase=0,failed=false,inFlight=false;
  return async(name,args,{deadlineMs=20000,signal}={})=>{
    const expected=phase===0?'review_capabilities':mode==='batch'?'review_claim_ready':'review_scope';
    const argument=mode==='batch'?'owner_id':'run_id';
    if(failed||inFlight||phase>=2||name!==expected||!exact(args,phase===0?[]:[argument])||phase>0&&(typeof args[argument]!=='string'||!UUID.test(args[argument]))||deadlineMs!==20000)fail('managed_mcp_sequence_invalid');
    inFlight=true;phase++;
    const started=performance.now(),requestId=randomUUID(),responsePath=join(directory,'response-'+phase+'.json');
    try{
      if(signal?.aborted)fail('managed_mcp_cancelled','unknown');
      await writeReviewOutput(stdout,JSON.stringify({protocol:'tsukimi-native-mcp-ipc/v1',request_id:requestId,name,arguments:args,response_path:responsePath})+'\n',{signal});
      for(;;){
        if(signal?.aborted)fail('managed_mcp_cancelled','unknown');
        if(performance.now()-started>=deadlineMs)fail('managed_mcp_timeout','unknown');
        let file;
        try{file=openSync(responsePath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
        catch(error){if(error.code!=='ENOENT')fail('managed_mcp_response_invalid','unknown');}
        if(file!==undefined){
          try{
            const before=fstatSync(file),maximum=(mode==='batch'?65536:262144)+1024;
            if(!before.isFile()||before.nlink!==1||before.size<1||before.size>maximum||(before.mode&0o077)!==0||
              typeof process.getuid==='function'&&before.uid!==process.getuid())fail('managed_mcp_response_invalid','unknown');
            // A writer can append after fstat. Never read toEOF unbounded:
            // one extra byte detects growth without allocating/reading it all.
            const buffer=Buffer.alloc(before.size+1);let count=0;
            while(count<buffer.length){const size=readSync(file,buffer,count,buffer.length-count,count);if(size===0)break;count+=size;}
            const bytes=buffer.subarray(0,count),after=fstatSync(file);
            if(bytes.length!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)fail('managed_mcp_response_invalid','unknown');
            const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
            if(!exact(value,['request_id','name','result'])||value.request_id!==requestId||value.name!==name||!object(value.result))fail('managed_mcp_response_invalid','unknown');
            return value.result;
          }catch(error){if(error instanceof HttpsReviewDriverError)throw error;fail('managed_mcp_response_invalid','unknown');}
          finally{closeSync(file);}
        }
        await new Promise(resolve=>setTimeout(resolve,25));
      }
    }catch(error){failed=true;if(signal?.aborted)fail('managed_mcp_cancelled','unknown');if(error instanceof HttpsReviewDriverError)throw error;fail('managed_mcp_output_unknown','unknown');}finally{inFlight=false;}
  };
}

export async function runNativeMcpReviewCli({args=process.argv.slice(2),stdout=process.stdout,stderr=process.stderr}={}){
  const controller=new AbortController(),cancel=()=>controller.abort();let receipt;
  process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  try{
    let mode,directory,preflight=false;
    for(let index=0;index<args.length;index++){
      if(args[index]==='--mode'&&mode===undefined)mode=args[++index];
      else if(args[index]==='--ipc-dir'&&directory===undefined)directory=args[++index];
      else if(args[index]==='--preflight'&&!preflight)preflight=true;
      else fail('arguments_invalid');
    }
    if(!['batch','scheduled'].includes(mode)||preflight&&directory!==undefined||!preflight&&!directory)fail('arguments_invalid');
    const invokeTool=preflight?undefined:createNativeMcpIpc({directory,mode,stdout});
    receipt=await runNativeMcpReview({mode,action:preflight?'preflight':'review',invokeTool,signal:controller.signal});
    await writeReviewOutput(stdout,JSON.stringify(receipt)+'\n',{signal:controller.signal});return 0;
  }catch(error){
    const authority=receipt&&authorities.get(receipt);
    const failure=receipt?new HttpsReviewDriverError('receipt_output_failed',{outcome:authority||receipt.gateway_verified?'unknown':'not_attempted',...authority}):error instanceof HttpsReviewDriverError?error:new HttpsReviewDriverError('managed_mcp_failed');
    try{await writeReviewOutput(stderr,JSON.stringify({...failure.toJSON(),protocol:PROTOCOL})+'\n');}catch{}
    return failure.outcome==='unknown'?3:1;
  }finally{process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=await runNativeMcpReviewCli();
