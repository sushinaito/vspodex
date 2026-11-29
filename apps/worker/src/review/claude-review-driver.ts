import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {captureClaudeData,type ClaudeBlock,type ClaudeMessage,type ClaudeTool,type ClaudeResponse,type createClaudeMessages} from './claude-messages';

export interface ClaudeToolCall {name:string;arguments:unknown;rpcId:string}
export interface ClaudeToolResult {content:readonly ({type:'text';text:string}|{type:'image';mimeType:string;data:string})[];structuredContent:{protocol:string;result:unknown};originalResponse:string;isError?:boolean}
export interface ClaudeDriverOptions {
 enabled?:boolean;work:boolean;role:'batch'|'scheduled';runId:string;deadlineMs:number;monotonicDeadline?:number;
 system:readonly ClaudeBlock[];tools:readonly ClaudeTool[];initialContent:readonly ClaudeBlock[];
 transport:Pick<ReturnType<typeof createClaudeMessages>,'send'|'status'|'whenIdle'>;
 callTool:(input:ClaudeToolCall)=>Promise<ClaudeToolResult>;
 validateTool:(input:ClaudeToolCall)=>boolean;
 finishPolicy?:(input:ClaudeToolCall)=>boolean;
 /** Synchronous trusted bookkeeping only, after whole-batch validation. */
 onResponse?:(value:Readonly<{attemptId:string;response:Extract<ClaudeResponse,{status:'response'}>}>)=>void;
 toolStatus?:()=>{pending:number};whenToolsIdle?:()=>Promise<void>;now?:()=>number;mono?:()=>number;
}
export type ClaudeDriverResult=Readonly<{status:'no_work'|'end_turn'|'incomplete';reason?:string;complete:false;knownTerminal:boolean;physicalPending:boolean;attempts:number;toolCalls:number}>;

/** Owned append-only client-tool loop. Text/end_turn has no finish authority. */
export function createClaudeReviewDriver(options:ClaudeDriverOptions){
 options=Object.freeze({...options,transport:Object.freeze({send:options.transport.send.bind(options.transport),status:options.transport.status.bind(options.transport),whenIdle:options.transport.whenIdle.bind(options.transport)})});
 const source=captureClaudeData({system:options.system,tools:options.tools,initialContent:options.initialContent});
 const messages:ClaudeMessage[]=[{role:'user',content:source.initialContent}];let attempts=0,toolCalls=0,runPromise:Promise<ClaudeDriverResult>|undefined,actualRun:Promise<ClaudeDriverResult>|undefined,inhibited=false;
 const pending=new Set<Promise<unknown>>();
 const own=<T>(p:Promise<T>)=>{pending.add(p);void p.then(()=>pending.delete(p),()=>pending.delete(p));return p;};
 const now=options.now??Date.now,mono=options.mono??(()=>performance.now());const monoDeadline=Math.min(mono()+Math.min(240000,options.deadlineMs-now()),options.monotonicDeadline??Infinity);
 const expired=()=>now()>=options.deadlineMs||mono()>=monoDeadline;
 const seenIds=new Set<string>(),toolNames=new Set(source.tools.map(t=>t.name));
 const state=()=>({pending:pending.size+options.transport.status().pending+(options.toolStatus?.().pending??0),inhibited:inhibited||options.transport.status().inhibited});
 const result=(status:ClaudeDriverResult['status'],reason?:string):ClaudeDriverResult=>Object.freeze({status,...(reason?{reason}:{}),complete:false,knownTerminal:state().pending===0&&!state().inhibited,physicalPending:state().pending>0,attempts,toolCalls});
 return Object.freeze({
  status:state,whenIdle:async()=>{if(actualRun)await actualRun;while(pending.size)await Promise.allSettled([...pending]);await options.transport.whenIdle();if(options.whenToolsIdle)await options.whenToolsIdle();},
  run(){if(runPromise)return runPromise;const actual=actualRun=Promise.resolve().then(async()=>{
   if(!options.enabled||!options.work)return result('no_work');
   while(!expired()){
    if(attempts>=8)return result('incomplete','attempt_limit');
    attempts++;
    const attemptId=randomUUID(),response=await own(options.transport.send({attemptId,system:source.system,tools:source.tools,messages:captureClaudeData(messages)}));
    if(response.status!=='response')return result('incomplete',response.reason);
    if(expired())return result('incomplete','run_deadline');
    const planned:ClaudeToolCall[]=[],ids=new Set<string>();
    for(const block of response.content){if(block.type!=='tool_use')continue;
     const input=captureClaudeData({name:block.name,arguments:block.input,rpcId:block.id}) as ClaudeToolCall;
     if(typeof input.rpcId!=='string'||seenIds.has(input.rpcId)||ids.has(input.rpcId)||!toolNames.has(input.name)||options.validateTool(input)!==true||input.name==='review_finish'&&(input.arguments as Record<string,unknown>)?.succeeded===true&&options.finishPolicy?.(input)!==true)return result('incomplete','tool_validation_or_finish_policy');
     ids.add(input.rpcId);planned.push(input);
    }
    if(toolCalls+planned.length>(options.role==='scheduled'?128:64))return result('incomplete','tool_limit');
    options.onResponse?.(Object.freeze({attemptId,response}));
    messages.push({role:'assistant',content:response.content});
    if(response.stopReason==='end_turn')return result('end_turn');
    const results:ClaudeBlock[]=[];
    for(const input of planned){
     if(expired())return result('incomplete','run_deadline');seenIds.add(input.rpcId);toolCalls++;
     const value=captureClaudeData(await own(Promise.resolve().then(()=>{if(expired()||inhibited)throw Error();return options.callTool(input);})));if(expired()||inhibited)return result('incomplete','run_deadline');
     if(!value||!Array.isArray(value.content)||typeof value.originalResponse!=='string'||Buffer.byteLength(value.originalResponse)>262144||!value.structuredContent||typeof value.structuredContent.protocol!=='string'||value.isError!==undefined&&typeof value.isError!=='boolean')throw Error();
     const semantic=JSON.stringify(value.structuredContent);if(Buffer.byteLength(semantic)>262144)throw Error();
     const content:ClaudeBlock[]=value.content.map(b=>b.type==='text'?b:{type:'image',source:{type:'base64',media_type:b.mimeType,data:b.data}});
     if(!content.some(b=>b.type==='text'&&b.text===semantic))content.push({type:'text',text:semantic});
     results.push({type:'tool_result',tool_use_id:input.rpcId,content,...(value.isError?{is_error:true}:{})});
     if(value.isError)return result('incomplete','tool_error');
    }
    messages.push({role:'user',content:results});
   }
   return result('incomplete','run_deadline');
  }).catch(()=>{inhibited=true;return result('incomplete','tool_or_transport_unknown');});
   runPromise=(async()=>{let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([actual,new Promise<ClaudeDriverResult>(resolve=>{timer=setTimeout(()=>{inhibited=true;resolve(result('incomplete','run_deadline'));},Math.max(1,Math.min(options.deadlineMs-now(),monoDeadline-mono())));})]);}finally{clearTimeout(timer);}
   })();return runPromise;
  }
 });
}
