import type {IncomingMessage,ServerResponse} from 'node:http';
import {z} from 'zod';
import {CursorReportOnly} from './cursor-contracts';
import type {PostgresReviewerWireStore,PostgresReviewerAuthorizedStore} from './postgres-store';
import {parseReviewerMcpCall,reviewerMcpTools,type McpReviewerRole} from './mcp-reviewer-tools';
import type {McpOAuthSession} from './mcp-oauth';
import {ReviewerEventError} from './mcp-reviewer-events';

const VERSION='2026-07-28';
const VERSION_KEY='io.modelcontextprotocol/protocolVersion';
const CAPS_KEY='io.modelcontextprotocol/clientCapabilities';
const INFO_KEY='io.modelcontextprotocol/clientInfo';
const SERVER_KEY='io.modelcontextprotocol/serverInfo';
const REQUEST_BYTES=1048576+16384;
const METADATA_CALLS=256;
const METADATA_BYTES=32768;
const UNKNOWN='review_outcome_unknown; verify state before any future attempt';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const record=z.record(z.unknown());
const id=z.union([z.string().min(1).max(128),z.number().int().safe()]);
const request=z.object({jsonrpc:z.literal('2.0'),id,method:z.string().min(1).max(128),params:record}).strict();
const metaKey=/^(?:[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\/)?(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?)?$/;
const clientInfo=z.object({name:z.string().min(1).max(128),version:z.string().min(1).max(128),title:z.string().optional(),description:z.string().optional(),websiteUrl:z.string().optional(),icons:z.array(z.object({src:z.string(),mimeType:z.string().optional(),sizes:z.array(z.string()).optional(),theme:z.enum(['light','dark']).optional()}).passthrough()).optional()}).passthrough();

function decodedName(header:string|string[]|undefined):string|undefined {
  if(typeof header!=='string'||header.length>2048)return;
  if(!header.startsWith('=?base64?'))return /^[\x21-\x7e](?:[\x09\x20-\x7e]*[\x21-\x7e])?$/.test(header)?header:undefined;
  const encoded=header.slice(9,-2);
  if(!header.endsWith('?=')||!encoded||! /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))return;
  const bytes=Buffer.from(encoded,'base64');if(bytes.toString('base64')!==encoded)return;
  try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{return;}
}

function validCapabilities(input:Record<string,unknown>):boolean {
  // Known fields retain their object shape; unknown extension fields remain
  // permitted, as the protocol requires. No capability is permission evidence.
  const known=['elicitation','sampling','roots','experimental','extensions'];
  if(!known.every(key=>input[key]===undefined||record.safeParse(input[key]).success))return false;
  for(const key of ['elicitation','sampling']){
    const item=input[key] as Record<string,unknown>|undefined;
    if(item&&!(key==='elicitation'?['form','url']:['context','tools']).every(field=>item[field]===undefined||record.safeParse(item[field]).success))return false;
  }
  for(const key of ['experimental','extensions']){
    const item=input[key] as Record<string,unknown>|undefined;
    if(item&&!Object.entries(item).every(([name,value])=>record.safeParse(value).success&&(key!=='extensions'||name.includes('/')&&metaKey.test(name))))return false;
  }
  return true;
}

export interface ReviewerMcpVerifier {
  verifyBearer(header:string|undefined):Promise<{subject:string;clientId:string;audience:string}>;
  verifyBearerSession?(header:string|undefined):Promise<McpOAuthSession>;
  protectedMetadata:{resource:string;authorization_servers:readonly string[];scopes_supported:readonly string[]};
  requiredScopes:readonly string[];
}

export interface ReviewerMcpEventMethods {
  listEvents(session:McpOAuthSession):Promise<unknown>;
  subscribe(session:McpOAuthSession,input:unknown):Promise<unknown>;
  unsubscribe(session:McpOAuthSession,input:unknown):Promise<unknown>;
}
export interface ReviewerMcpControlStore {
  persistence:'durable';
  /** Pessimistic reservation BEFORE Auth/control work; retained on failure or
   * unknown acknowledgement. At most256 attempts and1MiB/role/UTCday. */
  reserveControl(input:{role:McpReviewerRole;kind:'metadata'|'event';maximumResponseBytes:32768}):Promise<string|undefined>;
  /** Exact full UTF8 wire charged before HTTP success; no double refund. */
  completeControl(input:{role:McpReviewerRole;reservationId:string;responseBytes:number}):Promise<boolean>;
}

function finiteJson(value:unknown,ancestors=new Set<object>(),depth=0):void {
  if(depth>32)throw new Error('Invalid reviewer response');
  if(value===null||typeof value==='boolean')return;
  if(typeof value==='number'){if(!Number.isFinite(value)||Number.isInteger(value)&&!Number.isSafeInteger(value))throw new Error('Invalid reviewer response');return;}
  if(typeof value==='string'){if(value.includes('\0')||Buffer.from(value,'utf8').toString('utf8')!==value)throw new Error('Invalid reviewer response');return;}
  if(typeof value!=='object'||ancestors.has(value)||!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)throw new Error('Invalid reviewer response');
  ancestors.add(value);for(const item of Object.values(value))finiteJson(item,ancestors,depth+1);ancestors.delete(value);
}

/** Import-inert modern MCP transport. Trusted composition binds one exact role,
 * resource verifier and one ALREADY EXISTING restricted PG store. This factory
 * installs no route and never opens/closes the shared store or reads env.
 */
export function createReviewerMcpHandler(options:{role:McpReviewerRole;resource:string;verifier?:ReviewerMcpVerifier;store?:PostgresReviewerWireStore;events?:ReviewerMcpEventMethods;control?:ReviewerMcpControlStore;now?:()=>number}){
  const {role,resource,verifier,store,events,control}=options,now=options.now??Date.now;
  if(events||control){
    if(!events||!['listEvents','subscribe','unsubscribe'].every(method=>typeof events[method as keyof ReviewerMcpEventMethods]==='function')||
      !control||control.persistence!=='durable'||typeof control.reserveControl!=='function'||typeof control.completeControl!=='function'||
      typeof verifier?.verifyBearerSession!=='function')throw new Error('Invalid MCP event composition');
  }
  const resourceURL=new URL(resource);
  if(resourceURL.protocol!=='https:'||resourceURL.username||resourceURL.password||resourceURL.search||resourceURL.hash||resourceURL.pathname!==`/internal/mcp/${role}`)throw new Error('Invalid MCP reviewer resource');
  const path=resourceURL.pathname;
  const metadataPath='/.well-known/oauth-protected-resource'+path;
  const metadataURL=resourceURL.origin+metadataPath;
  const authorizedStore=store as Partial<PostgresReviewerAuthorizedStore>|undefined;
  const enabled=!!store&&!!verifier&&typeof verifier.verifyBearerSession==='function'&&typeof authorizedStore?.callWireAuthorized==='function'&&verifier.protectedMetadata.resource===resource;
  const serverInfo={name:'tsukimi-reviewer-'+role,version:'1.0.0'};
  const tools=reviewerMcpTools(role,verifier?.requiredScopes??[]);
  let active=0,metadataActive=0,closing=false,drained:(()=>void)|undefined,closePromise:Promise<void>|undefined;
  const settleDrain=()=>{if(!active&&!metadataActive)drained?.();};
  let day=-1,metadataCount=0;
  const result=(body:Record<string,unknown>)=>({...body,resultType:'complete',_meta:{[SERVER_KEY]:serverInfo}});
  const send=(res:ServerResponse,status:number,value:unknown,headers:Record<string,string>={})=>{
    if(res.destroyed)return;
    res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','MCP-Protocol-Version':VERSION,...headers});res.end(JSON.stringify(value));
  };
  const rpcError=(res:ServerResponse,status:number,rpcId:string|number|null,code:number,message:string,data?:unknown)=>send(res,status,{jsonrpc:'2.0',...(rpcId===null?{}:{id:rpcId}),error:{code,message,...(data?{data}:{})}});
  const bounded=async<T>(work:()=>Promise<T>,pending:Set<Promise<unknown>>):Promise<T>=>{
    // A response timeout does not cancel queued or executing control work.
    // Its request remains admitted until the actual promise settles.
    const actual=Promise.resolve().then(work);pending.add(actual);
    void actual.then(()=>pending.delete(actual),()=>pending.delete(actual));
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([actual,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('MCP control unavailable')),5000);timer.unref();})]);}
    finally{if(timer)clearTimeout(timer);}
  };
  const reserve=async(res:ServerResponse,kind:'metadata'|'event',pending:Set<Promise<unknown>>):Promise<string|undefined>=>{
    if(!control)return undefined;
    try{
      const reservation=await bounded(()=>control.reserveControl({role,kind,maximumResponseBytes:32768}),pending);
      if(typeof reservation==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(reservation))return reservation;
      send(res,429,{error:'mcp_control_limit'});return undefined;
    }catch{send(res,503,{error:'mcp_control_unavailable'});return undefined;}
  };
  const complete=async(res:ServerResponse,rpcId:string|number|null,wire:string,reservation:string|undefined,pending:Set<Promise<unknown>>):Promise<boolean>=>{
    if(!control)return true;
    try{if(reservation&&await bounded(()=>control.completeControl({role,reservationId:reservation,responseBytes:Buffer.byteLength(wire)}),pending)===true)return true;}catch{/* Reservation stays charged. */}
    rpcError(res,503,rpcId,-32000,UNKNOWN);return false;
  };
  const metadata=async(res:ServerResponse,rpcId:string|number|null,value:unknown,pending:Set<Promise<unknown>>,plain=false,reservation?:string)=>{
    if(control&&!reservation){reservation=await reserve(res,'metadata',pending);if(!reservation)return;}
    const time=now();if(!Number.isFinite(time)||time<0){send(res,503,{error:'mcp_clock_unavailable'});return;}
    const today=Math.floor(time/86400000);if(today!==day){day=today;metadataCount=0;}
    if(metadataCount>=METADATA_CALLS){send(res,429,{jsonrpc:'2.0',id:rpcId,error:{code:-32000,message:'mcp_metadata_limit'}},{'retry-after':String(Math.max(1,Math.ceil(((today+1)*86400000-time)/1000)))});return;}
    const wire=JSON.stringify(plain?value:{jsonrpc:'2.0',id:rpcId,result:result(value as Record<string,unknown>)});
    if(Buffer.byteLength(wire)>METADATA_BYTES){send(res,500,{error:'mcp_metadata_invalid'});return;}
    metadataCount++;
    if(!await complete(res,rpcId,wire,reservation,pending))return;
    if(!res.destroyed){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','MCP-Protocol-Version':VERSION});res.end(wire);}
  };
  return {
    close():Promise<void>{closing=true;return closePromise??=(async()=>{if(active||metadataActive)await new Promise<void>(resolve=>{drained=resolve;});})();},
    async handle(req:IncomingMessage,res:ServerResponse):Promise<void>{
      if(!enabled||closing){send(res,503,{error:'mcp_reviewer_disabled'});return;}
      if(req.headers.origin!==undefined){send(res,403,{error:'origin_not_allowed'});return;}
      if(req.url===metadataPath&&req.method==='GET'){
        if(metadataActive>=2){send(res,429,{error:'review_busy; defer'},{'retry-after':'1'});return;}
        metadataActive++;const pending=new Set<Promise<unknown>>();
        try{await metadata(res,null,verifier!.protectedMetadata,pending,true);}
        finally{await Promise.allSettled([...pending]);metadataActive--;settleDrain();}
        return;
      }
      if(req.url!==path){send(res,404,{error:'mcp_path_invalid'});return;}
      if(req.method!=='POST'){send(res,405,{error:'post_required'},{Allow:'POST'});return;}
      if(req.headers['mcp-session-id']!==undefined){send(res,400,{error:'mcp_session_not_supported'});return;}
      if(req.headers['content-type']?.split(';',1)[0]?.trim().toLowerCase()!=='application/json'){send(res,415,{error:'json_required'});return;}
      const accepts=(req.headers.accept??'').split(',').filter(media=>{
        const quality=media.split(';').slice(1).map(part=>part.trim()).find(part=>part.startsWith('q='));
        return quality===undefined||Number.isFinite(Number(quality.slice(2)))&&Number(quality.slice(2))>0&&Number(quality.slice(2))<=1;
      }).map(media=>media.split(';',1)[0]!.trim().toLowerCase());
      if(!accepts.includes('application/json')||!accepts.includes('text/event-stream')){send(res,406,{error:'mcp_accept_required'});return;}
      if(active>=2){send(res,429,{error:'review_busy; defer'},{'retry-after':'1'});return;}
      active++;const pending=new Set<Promise<unknown>>();
      try {
        const controlMethod=req.headers['mcp-method'];
        const needsControl=control&&typeof controlMethod==='string'&&['server/discover','tools/list','events/list','events/subscribe','events/unsubscribe'].includes(controlMethod);
        const reservation=needsControl?await reserve(res,controlMethod.startsWith('events/')?'event':'metadata',pending):undefined;
        if(needsControl&&!reservation)return;
        let verifiedSession:McpOAuthSession|undefined;
        try{
          const principal=await verifier!.verifyBearerSession!(req.headers.authorization);
          if(principal.audience!==resource||!uuid.test(principal.subject)||!uuid.test(principal.clientId)||!uuid.test(principal.sessionId)||
            !Number.isSafeInteger(principal.issuedAt)||principal.issuedAt<1||!Number.isSafeInteger(principal.expiresAt)||principal.expiresAt<=principal.issuedAt||principal.expiresAt-principal.issuedAt>3600)throw new Error('MCP principal mismatch');
          verifiedSession=Object.freeze({...principal});
        }catch{send(res,401,{error:'unauthorized'},{'www-authenticate':`Bearer resource_metadata="${metadataURL}"`});return;}
        let message:unknown;
        const timer=setTimeout(()=>req.destroy(),5000);timer.unref();
        try{
          if(Number(req.headers['content-length'])>REQUEST_BYTES){send(res,413,{error:'request_limit'});req.resume();return;}
          const chunks:Buffer[]=[];let bytes=0;
          for await(const chunk of req){const part=Buffer.from(chunk);bytes+=part.length;if(bytes>REQUEST_BYTES){send(res,413,{error:'request_limit'});req.resume();return;}chunks.push(part);}
          message=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        }catch{rpcError(res,400,null,-32700,'Invalid JSON request');return;}
        finally{clearTimeout(timer);}
        const parsed=request.safeParse(message);
        if(!parsed.success){rpcError(res,400,null,-32600,'Invalid JSON-RPC request');return;}
        const {id:rpcId,method,params}=parsed.data;
        const meta=params._meta;
        if(meta===null||typeof meta!=='object'||Array.isArray(meta)||!Object.hasOwn(meta,VERSION_KEY)||!Object.hasOwn(meta,CAPS_KEY)){
          rpcError(res,400,rpcId,-32602,'Required MCP request metadata missing');return;
        }
        const envelope=meta as Record<string,unknown>,caps=envelope[CAPS_KEY],info=envelope[INFO_KEY];
        if(Object.keys(envelope).some(key=>!metaKey.test(key))||typeof envelope[VERSION_KEY]!=='string'||caps===null||typeof caps!=='object'||Array.isArray(caps)||!validCapabilities(caps as Record<string,unknown>)||
          info!==undefined&&!clientInfo.safeParse(info).success||envelope.progressToken!==undefined&&!z.union([z.string(),z.number().finite()]).safeParse(envelope.progressToken).success||
          envelope['io.modelcontextprotocol/logLevel']!==undefined&&!z.enum(['debug','info','notice','warning','error','critical','alert','emergency']).safeParse(envelope['io.modelcontextprotocol/logLevel']).success){
          rpcError(res,400,rpcId,-32602,'Invalid MCP request metadata');return;
        }
        if(envelope[VERSION_KEY]!==VERSION){rpcError(res,400,rpcId,-32022,'Unsupported protocol version',{supported:[VERSION],requested:envelope[VERSION_KEY]});return;}
        const nameField=method==='tools/call'||method==='prompts/get'?'name':method==='resources/read'?'uri':undefined;
        if(req.headers['mcp-protocol-version']!==VERSION||req.headers['mcp-method']!==method||nameField&&(typeof params[nameField]!=='string'||decodedName(req.headers['mcp-name'])!==params[nameField])||!nameField&&req.headers['mcp-name']!==undefined){
          rpcError(res,400,rpcId,-32020,'MCP header mismatch');return;
        }
        if(method==='server/discover'||method==='tools/list'){
          if(Object.keys(params).some(key=>key!=='_meta'&&(method!=='tools/list'||key!=='cursor'))||method==='tools/list'&&params.cursor!==undefined&&params.cursor!==''){
            rpcError(res,400,rpcId,-32602,'Invalid MCP parameters');return;
          }
          await metadata(res,rpcId,method==='server/discover'?{supportedVersions:[VERSION],capabilities:{tools:{},...(events?{events:{}}:{})},ttlMs:0,cacheScope:'private'}:{tools,ttlMs:0,cacheScope:'private'},pending,false,reservation);return;
        }
        if(events&&['events/list','events/subscribe','events/unsubscribe'].includes(method)){
          if(!reservation||!verifiedSession){rpcError(res,503,rpcId,-32000,'mcp_control_unavailable');return;}
          const input=Object.fromEntries(Object.entries(params).filter(([key])=>key!=='_meta'));
          if(method==='events/list'&&(Object.keys(input).some(key=>key!=='cursor')||input.cursor!==undefined&&input.cursor!=='')){
            rpcError(res,400,rpcId,-32602,'Invalid event list parameters');return;
          }
          try{
            const value=method==='events/list'?await events.listEvents(verifiedSession):method==='events/subscribe'?await events.subscribe(verifiedSession,input):await events.unsubscribe(verifiedSession,input);
            finiteJson(value);if(!record.safeParse(value).success)throw new Error('Invalid event response');
            const wire=JSON.stringify({jsonrpc:'2.0',id:rpcId,result:result(value as Record<string,unknown>)});
            if(Buffer.byteLength(wire)>METADATA_BYTES)throw new Error('Invalid event response');
            if(!await complete(res,rpcId,wire,reservation,pending))return;
            if(!res.destroyed){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','MCP-Protocol-Version':VERSION});res.end(wire);}
          }catch(error){
            if(error instanceof ReviewerEventError&&error.code==='callback_failed')rpcError(res,200,rpcId,-32015,'Callback endpoint verification failed',{reason:'challenge_failed'});
            else if(error instanceof ReviewerEventError&&error.code==='invalid_request')rpcError(res,400,rpcId,-32602,'Invalid event parameters');
            else if(error instanceof ReviewerEventError&&error.code==='unauthorized')rpcError(res,401,rpcId,-32001,'Event authorization denied');
            else rpcError(res,503,rpcId,-32000,UNKNOWN);
          }
          return;
        }
        if(method!=='tools/call'){rpcError(res,404,rpcId,-32601,'MCP method not found');return;}
        if(Object.keys(params).some(key=>!['name','arguments','_meta'].includes(key))||typeof params.name!=='string'||params.arguments!==undefined&&!record.safeParse(params.arguments).success){
          rpcError(res,400,rpcId,-32602,'Invalid tool parameters');return;
        }
        const operation=parseReviewerMcpCall(role,params.name,params.arguments??{});
        if(!operation){rpcError(res,400,rpcId,-32602,'Invalid reviewer tool or arguments');return;}
        try{
          const wire=await authorizedStore!.callWireAuthorized!(operation,response=>{
            finiteJson(response.result);
            if(response.protocol!==operation.protocol)throw new Error('Reviewer protocol mismatch');
            return JSON.stringify({jsonrpc:'2.0',id:rpcId,result:result({content:[{type:'text',text:'Review operation completed; see structuredContent.'}],structuredContent:response})});
          },verifiedSession!);
          if(!res.destroyed){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','MCP-Protocol-Version':VERSION});res.end(wire);}
        }catch(error){send(res,200,{jsonrpc:'2.0',id:rpcId,result:result({isError:true,content:[{type:'text',text:error instanceof CursorReportOnly?'review_report_only':UNKNOWN}]})});}
      }finally{await Promise.allSettled([...pending]);active--;settleDrain();}
    },
  };
}
