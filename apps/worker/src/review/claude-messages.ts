import {CLAUDE_REPLAY_OUTPUT_CONFIG} from '@tsukimi/db/d1';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {claudeUsageMicroUsd,type ClaudeBudgetRequest,type ClaudeTokenUsage,type ClaudeReviewBudget,type ClaudeBudgetReservation} from './claude-review-budget';

export const CLAUDE_MODEL='claude-sonnet-5-5' as const;
export type ClaudeBlock=Readonly<Record<string,unknown>>;
export interface ClaudeMessage {role:'user'|'assistant';content:readonly ClaudeBlock[]}
export interface ClaudeTool {name:string;description:string;input_schema:Readonly<Record<string,unknown>>;cache_control?:{type:'ephemeral';ttl?:'5m'}}
export type ClaudeAuthority=Pick<ClaudeBudgetRequest,'runId'|'kernelRunId'|'workerId'|'ownerId'|'role'|'generation'|'sourceHash'|'deadlineMs'>;
export type ClaudeUsage=ClaudeTokenUsage;
export type ClaudeLedger=Pick<ClaudeReviewBudget,'reserve'|'settle'>&Partial<Pick<ClaudeReviewBudget,'status'|'whenIdle'>>;
export interface ClaudeHttpDiagnostic {readonly httpStatus:number;readonly requestId:string|null}
export type ClaudeResponse=Readonly<{status:'response';content:readonly ClaudeBlock[];stopReason:'end_turn'|'tool_use';usage:ClaudeUsage}>|Readonly<{status:'incomplete';reason:string;diagnostic?:Readonly<ClaudeHttpDiagnostic>}>;
/** Private host evidence, never a model tool or public diagnostic. The body has
 * no authentication headers. Only a settled, supported actual attempt enters it. */
export interface ClaudeAttemptEvidence {readonly attemptId:string;readonly requestBody:string;readonly reservation:ClaudeBudgetReservation;readonly actualMicroUsd:number;readonly response:Extract<ClaudeResponse,{status:'response'}>}
/** Private accounting of the original settled attempt, including unsupported
 * stop reasons. It never grants semantic, correction or completion authority. */
export interface ClaudeAttemptBillingEvidence {readonly status:'settled';readonly attemptId:string;readonly requestBody:string;readonly reservation:ClaudeBudgetReservation;readonly usage:ClaudeUsage;readonly actualMicroUsd:number}
export interface ClaudeSend {attemptId:string;system:readonly ClaudeBlock[];tools:readonly ClaudeTool[];messages:readonly ClaudeMessage[]}
export interface ClaudeMessagesOptions {responseFormat?:'replay-json';enabled?:boolean;apiKey?:string;workspaceId?:string;authority:ClaudeAuthority;ledger:ClaudeLedger;fetchImpl:typeof fetch;now?:()=>number;mono?:()=>number;monotonicDeadline?:number;/** Smaller bounds for isolated deadline fixtures only. */requestMs?:number;drainMs?:number}
const sha=(s:string|Uint8Array)=>createHash('sha256').update(s).digest('hex');
const failure=(reason:string,diagnostic?:Readonly<ClaudeHttpDiagnostic>):ClaudeResponse=>Object.freeze({status:'incomplete',reason,...(diagnostic?{diagnostic}:{})});
export function captureClaudeData<T>(source:T):T{
 let nodes=0;
 const copy=(v:unknown,depth:number):unknown=>{
  if(++nodes>32768||depth>64)throw Error();
  if(v===null||typeof v==='boolean')return v;
  if(typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'&&Buffer.byteLength(v)<=1048576&&!/[\uD800-\uDFFF]/u.test(v))return v;
  if(!v||typeof v!=='object')throw Error();
  if(Array.isArray(v))return Object.freeze(v.map(x=>copy(x,depth+1)));
  if(![Object.prototype,null].includes(Object.getPrototypeOf(v)))throw Error();
  const d=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(v);if(keys.some(k=>typeof k!=='string'||!d[k]?.enumerable||!Object.hasOwn(d[k]!,'value')))throw Error();
  return Object.freeze(Object.fromEntries((keys as string[]).map(k=>[k,copy(d[k]!.value,depth+1)])));
 };
 return copy(source,0) as T;
}
const snapshot=captureClaudeData;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const allowed=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).every(k=>keys.includes(k));
function requestImages(input:ClaudeSend):{imageCount:number;imageBytes:number;imageHash:string}{
 const images:[string,number][]=[];let imageBytes=0;
 const cache=(v:unknown)=>v===undefined||record(v)&&v.type==='ephemeral'&&allowed(v,['type','ttl'])&&(v.ttl===undefined||v.ttl==='5m');
 const block=(v:ClaudeBlock,role:'system'|'user'|'assistant',depth=0):void=>{
  if(depth>1||!record(v))throw Error();
  if(v.type==='text'){if(typeof v.text!=='string'||!allowed(v,['type','text','cache_control'])||!cache(v.cache_control))throw Error();}
  else if(v.type==='image'&&role==='user'){
   const s=v.source;if(!allowed(v,['type','source'])||!record(s)||!allowed(s,['type','media_type','data'])||s.type!=='base64'||s.media_type!=='image/jpeg'||typeof s.data!=='string'||s.data.length>60076||!/^([A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s.data))throw Error();
   const data=Buffer.from(s.data,'base64');if(data.toString('base64')!==s.data||data.length<4||data.length>45056||data[0]!==255||data[1]!==216||data[data.length-2]!==255||data[data.length-1]!==217||images.length>=64)throw Error();images.push([sha(data),data.length]);imageBytes+=data.length;
  }else if(v.type==='tool_result'&&role==='user'){
   if(!allowed(v,['type','tool_use_id','content','is_error'])||typeof v.tool_use_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(v.tool_use_id)||v.is_error!==undefined&&typeof v.is_error!=='boolean')throw Error();
   if(typeof v.content!=='string'){if(!Array.isArray(v.content)||v.content.length>128)throw Error();for(const child of v.content)block(child,role,depth+1);}
  }else if(role==='assistant'&&v.type==='tool_use'){if(typeof v.id!=='string'||typeof v.name!=='string'||!record(v.input))throw Error();}
  else if(role==='assistant'&&v.type==='thinking'){if(typeof v.thinking!=='string'||typeof v.signature!=='string')throw Error();}
  else if(role==='assistant'&&v.type==='redacted_thinking'){if(typeof v.data!=='string')throw Error();}
  else throw Error();
 };
 if(!uuid.test(input.attemptId)||!Array.isArray(input.system)||input.system.length>128||!Array.isArray(input.tools)||input.tools.length>32||!Array.isArray(input.messages)||input.messages.length<1||input.messages.length>17)throw Error();
 input.system.forEach(v=>block(v,'system'));
 const names=new Set<string>();for(const tool of input.tools){const name=tool.name;if(!record(tool)||!allowed(tool,['name','description','input_schema','cache_control'])||typeof name!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(name)||names.has(name)||typeof tool.description!=='string'||!record(tool.input_schema)||!cache(tool.cache_control))throw Error();names.add(name);}
 for(const m of input.messages){const role=m.role,content=m.content;if(!record(m)||!allowed(m as unknown as Record<string,unknown>,['role','content'])||!['user','assistant'].includes(role)||!Array.isArray(content)||content.length>128)throw Error();content.forEach(v=>block(v,role));}
 return {imageCount:images.length,imageBytes,imageHash:sha(JSON.stringify(images))};
}
/** Reject duplicate keys at every level before normal JSON extraction. */
function strictJson(text:string):unknown{
 let p=0,nodes=0;const space=()=>{while(/[\t\n\r ]/.test(text[p]??'!'))p++;};
 const string=()=>{const start=p;if(text[p++]!=='"')throw Error();while(p<text.length){const c=text[p++];if(c==='\\'){p++;continue;}if(c==='"'){const value=JSON.parse(text.slice(start,p)) as string;if(/[\uD800-\uDFFF]/u.test(value))throw Error();return value;}}throw Error();};
 const value=(depth:number):void=>{
  if(++nodes>32768||depth>64)throw Error();space();const c=text[p];
  if(c==='"'){string();return;}
  if(c==='{'){p++;space();const seen=new Set<string>();if(text[p]==='}'){p++;return;}for(;;){space();const key=string();if(seen.has(key))throw Error();seen.add(key);space();if(text[p++]!==':')throw Error();value(depth+1);space();const next=text[p++];if(next==='}')return;if(next!==',')throw Error();}}
  if(c==='['){p++;space();if(text[p]===']'){p++;return;}for(;;){value(depth+1);space();const next=text[p++];if(next===']')return;if(next!==',')throw Error();}}
  const match=/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(p));if(!match)throw Error();p+=match[0].length;
 };
 value(0);space();if(p!==text.length)throw Error();return snapshot(JSON.parse(text));
}
function tokenUsage(source:unknown):ClaudeUsage|undefined{
 if(!record(source))return;const keys=['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens'] as const;
 if(keys.some(k=>!Number.isSafeInteger(source[k])||Number(source[k])<0)||Number(source.output_tokens)>4096||Number(source.input_tokens)+Number(source.cache_creation_input_tokens)+Number(source.cache_read_input_tokens)>1000000)return;
 const creation=source.cache_creation??{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0};
 if(!record(creation)||['ephemeral_5m_input_tokens','ephemeral_1h_input_tokens'].some(k=>!Number.isSafeInteger(creation[k])||Number(creation[k])<0)||Number(creation.ephemeral_5m_input_tokens)+Number(creation.ephemeral_1h_input_tokens)!==source.cache_creation_input_tokens)return;
 if(source.server_tool_use!==undefined&&(!record(source.server_tool_use)||Object.values(source.server_tool_use).some(v=>v!==0)))return;
 return snapshot({...Object.fromEntries(keys.map(k=>[k,source[k]])),cache_creation:creation}) as unknown as ClaudeUsage;
}
function envelope(source:unknown):{content:readonly ClaudeBlock[];stop:string;usage:ClaudeUsage}|undefined{
 if(!record(source)||Object.hasOwn(source,'error')||source.type!=='message'||source.role!=='assistant'||source.model!==CLAUDE_MODEL||typeof source.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(source.id)||!Array.isArray(source.content)||source.content.length>64||typeof source.stop_reason!=='string')return;
 const usage=tokenUsage(source.usage);if(!usage)return;
 const ids=new Set<string>();let visible=0,uses=0;
 for(const b of source.content){
  if(!record(b))return;
  if(b.type==='text'){if(typeof b.text!=='string'||(visible+=Buffer.byteLength(b.text))>32768)return;}
  else if(b.type==='thinking'){if(typeof b.thinking!=='string'||typeof b.signature!=='string')return;}
  else if(b.type==='redacted_thinking'){if(typeof b.data!=='string')return;}
  else if(b.type==='tool_use'){
   if(typeof b.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(b.id)||ids.has(b.id)||typeof b.name!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(b.name)||!record(b.input)||Object.keys(b).some(k=>!['type','id','name','input','caller'].includes(k))||b.caller!==undefined&&(!record(b.caller)||b.caller.type!=='direct'||Object.keys(b.caller).length!==1))return;ids.add(b.id);uses++;
  }else return;
 }
 if(source.stop_reason==='tool_use'?uses===0:uses!==0)return;
 return {content:snapshot(source.content),stop:source.stop_reason,usage};
}

/** Fixed endpoint/model; injected private key, ledger and HTTP. No SDK/env,
 * retry, fallback, token-count endpoint or SQL/finish authority. */
export function createClaudeMessages(options:ClaudeMessagesOptions){
 const responseFormat=options.responseFormat;if(responseFormat!==undefined&&responseFormat!=='replay-json')throw Error('Invalid Claude output format');
 const outputConfig=responseFormat==='replay-json'?CLAUDE_REPLAY_OUTPUT_CONFIG:{effort:'medium' as const};
 const authority=snapshot(options.authority),pending=new Set<Promise<unknown>>(),cache=new Map<string,{body:string;promise:Promise<ClaudeResponse>}>(),proofs=new Map<string,Readonly<ClaudeAttemptEvidence>>(),billing=new Map<string,Readonly<ClaudeAttemptBillingEvidence>>(),executions=new Map<string,Readonly<{dispatched:boolean;usageSettled:boolean}>>(),enabled=options.enabled===true,key=options.apiKey,workspaceId=options.workspaceId;
 const fetchImpl=options.fetchImpl,reserve=options.ledger.reserve.bind(options.ledger),settle=options.ledger.settle.bind(options.ledger),ledgerStatus=options.ledger.status?.bind(options.ledger),ledgerIdle=options.ledger.whenIdle?.bind(options.ledger);
 let active=false,attempts=0,inhibited=false;
 const now=options.now??Date.now,mono=options.mono??(()=>performance.now());
 const wallStart=now(),monoStart=mono(),runMonoDeadline=Math.min(monoStart+Math.min(240000,authority.deadlineMs-wallStart),options.monotonicDeadline??Infinity),requestMs=options.requestMs??30000,drainMs=options.drainMs??5000;
 if(['runId','kernelRunId','workerId'].some(k=>!uuid.test(authority[k as 'runId']))||!['batch','scheduled'].includes(authority.role)||(authority.role==='batch'?!authority.ownerId||!uuid.test(authority.ownerId):authority.ownerId!==null)||!/^[a-f0-9]{32}$/.test(authority.generation)||!/^[a-f0-9]{64}$/.test(authority.sourceHash)||!Number.isSafeInteger(requestMs)||requestMs<1||requestMs>30000||!Number.isSafeInteger(drainMs)||drainMs<1||drainMs>5000||!Number.isFinite(wallStart)||!Number.isFinite(monoStart)||!Number.isSafeInteger(authority.deadlineMs)||authority.deadlineMs>wallStart+240000||workspaceId!==undefined&&(!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId)))throw Error('Invalid Claude transport configuration');
 const runExpired=()=>now()>=authority.deadlineMs||mono()>=runMonoDeadline;
 const own=<T>(source:Promise<T>):Promise<T>=>{const p=Promise.resolve(source);pending.add(p);void p.then(()=>pending.delete(p),()=>pending.delete(p));return p;};
 const read=async(response:Response,expired:()=>boolean,cancel:(reader:ReadableStreamDefaultReader<Uint8Array>)=>Promise<void>,onReader:(reader:ReadableStreamDefaultReader<Uint8Array>)=>void)=>{
  if(!response.body)throw Error();const reader=response.body.getReader(),parts:Uint8Array[]=[];let total=0,done=false,count=0;
  onReader(reader);try{while(!done){if(expired())throw Error();const next=await own(reader.read());if(expired())throw Error();done=next.done;if(done)break;
   const prototype=Object.getPrototypeOf(Uint8Array.prototype),tag=Object.getOwnPropertyDescriptor(prototype,Symbol.toStringTag)!.get!.call(next.value),length=Object.getOwnPropertyDescriptor(prototype,'byteLength')!.get!.call(next.value);
   if(tag!=='Uint8Array'||!Number.isSafeInteger(length)||length<0||(total+=length)>262144||++count>1024)throw Error();
   const buffer=Object.getOwnPropertyDescriptor(prototype,'buffer')!.get!.call(next.value),offset=Object.getOwnPropertyDescriptor(prototype,'byteOffset')!.get!.call(next.value);parts.push(Buffer.from(new Uint8Array(buffer,offset,length)));
  }return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));}
  finally{if(!done)await cancel(reader);reader.releaseLock();}
 };
 return Object.freeze({
  attemptEvidence:(attemptId:string):Readonly<ClaudeAttemptEvidence>|null=>proofs.get(attemptId)??null,
  attemptBillingEvidence:(attemptId:string):Readonly<ClaudeAttemptBillingEvidence>|null=>billing.get(attemptId)??null,
  /** Private health accounting only. Dispatch/settlement does not grant a
   * supported response proof, removal permit or physical-cancellation proof. */
  attemptExecution:(attemptId:string)=>executions.get(attemptId)??null,
  status:()=>Object.freeze({pending:pending.size+(ledgerStatus?.().pending??0),inhibited}),
  whenIdle:async()=>{while(pending.size)await Promise.allSettled([...pending]);if(ledgerIdle)try{await ledgerIdle();}catch{inhibited=true;throw Error('claude_ledger_drain_unknown');}},
  send(input:ClaudeSend):Promise<ClaudeResponse>{
   if(!enabled||typeof key!=='string'||!key||/[\r\n]/.test(key))return Promise.resolve(failure('disabled_or_missing_key'));
   let body:string,captured:ClaudeSend,images:ReturnType<typeof requestImages>;
   try{captured=snapshot(input);if(responseFormat==='replay-json'&&captured.tools.length!==0)throw Error();images=requestImages(captured);body=JSON.stringify({model:CLAUDE_MODEL,max_tokens:4096,output_config:outputConfig,system:captured.system,tools:captured.tools,messages:captured.messages});if(Buffer.byteLength(body)>1048576)throw Error();}catch{return Promise.resolve(failure('request_invalid_or_oversized'));}
   const previous=cache.get(captured.attemptId);if(previous)return previous.body===body?previous.promise:Promise.resolve(failure('attempt_binding_mismatch'));
   if(active||inhibited||attempts>=8||runExpired())return Promise.resolve(failure('busy_inhibited_or_attempt_limit'));active=true;attempts++;
   executions.set(captured.attemptId,Object.freeze({dispatched:false,usageSettled:false}));
   const controller=new AbortController(),wallDeadline=Math.min(authority.deadlineMs,now()+requestMs),monoDeadline=Math.min(runMonoDeadline,mono()+requestMs);
   const expired=()=>runExpired()||now()>=wallDeadline||mono()>=monoDeadline;
   let reader:ReadableStreamDefaultReader<Uint8Array>|undefined,cancelPromise:Promise<void>|undefined,timer:ReturnType<typeof setTimeout>|undefined,drainTimer:ReturnType<typeof setTimeout>|undefined,admitted=false,usageSettled=false;
   let diagnostic:Readonly<ClaudeHttpDiagnostic>|undefined;
   const cancel=(value:ReadableStreamDefaultReader<Uint8Array>)=>cancelPromise??=own(Promise.resolve().then(()=>value.cancel()).catch(()=>{inhibited=true;throw Error('cleanup_unknown');}));
   const actual=Promise.resolve().then(async():Promise<ClaudeResponse>=>{
    if(expired())return failure('request_deadline');
    const reservation=await own(reserve({...authority,attemptId:captured.attemptId,requestHash:sha(body),requestBytes:Buffer.byteLength(body),...images,maxTokens:4096,model:CLAUDE_MODEL,effort:'medium'}));
    if(reservation.status!=='admitted'){if(reservation.status==='unknown')inhibited=true;return failure('admission_'+reservation.status);}
    admitted=true;
    if(expired())return failure('request_deadline');
    const response=await own(Promise.resolve().then(()=>{if(expired()||inhibited)throw Error();executions.set(captured.attemptId,Object.freeze({dispatched:true,usageSettled:false}));return fetchImpl('https://api.anthropic.com/v1/messages',{method:'POST',redirect:'error',headers:{'content-type':'application/json','anthropic-version':'2023-06-01','x-api-key':key,...(workspaceId?{'anthropic-workspace-id':workspaceId}:{})},body,signal:controller.signal});}));
    // Only allowlisted metadata survives a failure; never retain provider text or credentials.
    const requestId=response.headers.get('request-id');
    diagnostic=Object.freeze({httpStatus:response.status,requestId:requestId&&/^req_[A-Za-z0-9_-]{1,124}$/.test(requestId)?requestId:null});
    if(expired()||response.status!==200||response.url&&response.url!=='https://api.anthropic.com/v1/messages'||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')){if(response.body)await own(Promise.resolve().then(()=>response.body!.cancel()));return failure(expired()?'request_deadline':'http_or_mime',diagnostic);}
    const value=envelope(strictJson(await read(response,expired,cancel,value=>{reader=value;})));if(!value)return failure('malformed_envelope',diagnostic);
    if(expired())return failure('request_deadline');
    const settled=await own(settle(reservation,value.usage));
    const cost=claudeUsageMicroUsd(value.usage);
    if(settled.status!=='settled'||cost===undefined||settled.actualMicroUsd!==cost)return failure('usage_unknown',diagnostic);
    usageSettled=true;
    executions.set(captured.attemptId,Object.freeze({dispatched:true,usageSettled:true}));
    billing.set(captured.attemptId,snapshot({status:'settled' as const,attemptId:captured.attemptId,requestBody:body,reservation,usage:value.usage,actualMicroUsd:cost}));
    if(expired())return failure('request_deadline');
    if(!['end_turn','tool_use'].includes(value.stop))return failure('stop_'+value.stop);
    const result=snapshot({status:'response' as const,content:value.content,stopReason:value.stop as 'end_turn'|'tool_use',usage:value.usage});
    proofs.set(captured.attemptId,snapshot({attemptId:captured.attemptId,requestBody:body,reservation,actualMicroUsd:settled.actualMicroUsd,response:result}));
    return result;
   }).catch(()=>{inhibited=true;return failure('transport_unknown',diagnostic);}).finally(()=>{active=false;if(admitted&&!usageSettled)inhibited=true;});
   own(actual);
   const publicResult=(async()=>{
    try{
     const first=await Promise.race([actual.then(value=>({settled:true as const,value})),new Promise<{settled:false}>(resolve=>{timer=setTimeout(()=>resolve({settled:false}),Math.max(1,Math.min(wallDeadline-now(),monoDeadline-mono())));})]);
     if(first.settled&&!expired())return first.value;
     inhibited=true;controller.abort();if(reader)void cancel(reader).catch(()=>{});
     const drained=await Promise.race([actual.then(()=>true),new Promise<false>(resolve=>{drainTimer=setTimeout(()=>resolve(false),drainMs);})]);
     return failure(drained?'request_deadline':'drain_unknown');
    }finally{clearTimeout(timer);clearTimeout(drainTimer);}
   })();
   cache.set(captured.attemptId,{body,promise:publicResult});return publicResult;
  }
 });
}
