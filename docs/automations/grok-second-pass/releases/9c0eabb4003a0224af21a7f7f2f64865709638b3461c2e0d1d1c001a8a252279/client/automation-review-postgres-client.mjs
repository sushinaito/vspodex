#!/usr/bin/env node
// One explicit typed HTTPS operation; no database, redirect or retry fallback.
import {request as httpRequest} from 'node:http';
import {request as httpsRequest,Agent as HttpsAgent} from 'node:https';
import {connect as tlsConnect} from 'node:tls';
import {isIP} from 'node:net';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {writeReviewOutput} from './automation-review-output.mjs';

const REQUEST_BYTES=1049600,DEADLINE_MS=20000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const specs={
  batch:{protocol:'tsukimi-cursor-review/v1',path:'/internal/cursor-review',prefix:'CURSOR',responseBytes:65536},
  scheduled:{protocol:'tsukimi-scheduled-review/v1',path:'/internal/scheduled-review',prefix:'SCHEDULED',responseBytes:262144},
};
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const uuid=value=>typeof value==='string'&&UUID.test(value);
const own=(value,key)=>Object.hasOwn(value,key);
const keys=(value,required,optional=[])=>plain(value)&&required.every(key=>own(value,key))&&Object.keys(value).every(key=>required.includes(key)||optional.includes(key));
const text=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max;
const md5=value=>typeof value==='string'&&/^[0-9a-f]{32}$/.test(value);
const scalar=value=>value===null||['string','number','boolean'].includes(typeof value);
const identifier=value=>typeof value==='string'&&/^[a-z][a-z0-9_]{0,62}$/.test(value);
const readTables=new Set(['channel','channel_platform_link','stream','stream_classification','stream_collaborator','external_streamer','external_stream','stream_event','stream_event_stream']);
const identityFields={channel:['display_name','slug','aliases','x_handle','sub_x_handle'],channel_platform_link:['platform_channel_id','platform_handle'],external_streamer:['raw_name','display_name','aliases','platform_handle','platform_channel_id','channel_url','secondary_handle','secondary_channel_id','secondary_channel_url']};
const writeTables=new Set(['stream_collaborator','external_streamer','external_stream','stream_event_stream']);
const operations={capabilities:[],claim_ready:[],scope:[],read:['query'],lookup_identities:['query'],find_collaborators:['stream_id'],mutate:['hosts','mutations'],classification:['stream_id','host_revision','expected_revision','reason','value'],create_event:['hosts','event','members'],upsert_twitch:['hosts','evidence'],finish:['succeeded']};
const host=url=>url.hostname.startsWith('[')?url.hostname.slice(1,-1):url.hostname;
const rejections=new Map([[400,['invalid_request','invalid_review_operation']],[401,['unauthorized']],[403,['origin_not_allowed','review_report_only']],
  [404,['review_path_invalid']],[405,['post_required']],[413,['request_limit']],[415,['json_required']],[429,['review_busy; defer']]]);

export class PostgresReviewClientError extends Error {
  constructor(code,outcome='not_attempted',status,owner_id){super(code);this.name='PostgresReviewClientError';this.outcome=outcome;this.status=status;this.owner_id=owner_id;}
  toJSON(){return {error:this.message,outcome:this.outcome,retry:false,...(this.status===undefined?{}:{status:this.status}),...(this.owner_id?{owner_id:this.owner_id}:{})};}
}
const local=code=>new PostgresReviewClientError(code);
function parse(bytes){
  const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  const check=(item,depth)=>{
    if(depth>64)throw Error();
    if(typeof item==='string'&&(/[\uD800-\uDFFF]/u.test(item)||item.includes('\0')))throw Error();
    if(typeof item==='number'&&(!Number.isFinite(item)||(Number.isInteger(item)&&!Number.isSafeInteger(item))))throw Error();
    if(item!==null&&typeof item==='object')for(const [key,nested]of Object.entries(item)){check(key,depth+1);check(nested,depth+1);}
  };
  check(value,0);return value;
}
function configuration({mode,environment=process.env,deadlineMs=DEADLINE_MS}={}){
  const spec=own(specs,mode)?specs[mode]:undefined;
  if(!spec||!plain(environment)||!Number.isInteger(deadlineMs)||deadlineMs<1||deadlineMs>DEADLINE_MS||
    environment.NODE_TLS_REJECT_UNAUTHORIZED==='0'||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw local('review_configuration_invalid');
  const other=mode==='batch'?'SCHEDULED':'CURSOR';
  if([other+'_REVIEW_URL',other+'_REVIEW_TOKEN'].some(key=>environment[key]!==undefined&&environment[key]!==''))throw local('review_configuration_invalid');
  if(Object.keys(environment).some(key=>environment[key]!==undefined&&environment[key]!==''&&
    (/(?:DATABASE_URL|POSTGRES(?:QL)?_URL|DATABASE_PASSWORD|DB_PASSWORD)$/.test(key)||/^PG[A-Z_]+$/.test(key)||/^SUPABASE_(?:SERVICE_ROLE_KEY|SECRET_KEY)$/.test(key)||/^(?:CURSOR|SCHEDULED)_REVIEW_(?:DATABASE|POSTGRES)/.test(key))))throw local('review_configuration_invalid');
  let endpoint,proxy,proxyAuthorization;
  const token=environment[spec.prefix+'_REVIEW_TOKEN'];
  try{
    const url=environment[spec.prefix+'_REVIEW_URL'];if(typeof url!=='string'||url.length>2048)throw Error();endpoint=new URL(url);
    if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!==spec.path||
      typeof token!=='string'||!/^[\x21-\x7e]{32,512}$/.test(token))throw Error();
    const proxyValue=environment.https_proxy??environment.HTTPS_PROXY??environment.http_proxy??environment.HTTP_PROXY;
    if(proxyValue!==undefined){
      if(typeof proxyValue!=='string'||!proxyValue||proxyValue.length>2048)throw Error();proxy=new URL(proxyValue);
      if(!['http:','https:'].includes(proxy.protocol)||!proxy.hostname||proxy.pathname!=='/'||proxy.search||proxy.hash)throw Error();
      if(proxy.username||proxy.password){
        const user=decodeURIComponent(proxy.username),password=decodeURIComponent(proxy.password);
        if(user.includes(':')||/[\0\r\n]/.test(user+password))throw Error();
        proxyAuthorization='Basic '+Buffer.from(user+':'+password).toString('base64');proxy.username='';proxy.password='';
      }
    }
  }catch{throw local('review_configuration_invalid');}
  return {spec,endpoint,proxy,proxyAuthorization,token,deadlineMs};
}
function requestInput(input,spec,mode){
  if(!(input instanceof Uint8Array)||input.byteLength>REQUEST_BYTES)throw local('review_request_limit');
  const bytes=Buffer.from(input);let value;
  try{value=parse(bytes);}catch{throw local('review_request_invalid');}
  if(!plain(value)||value.protocol!==spec.protocol||!own(operations,value.operation)||
    (mode==='scheduled'&&['claim_ready','finish'].includes(value.operation)))throw local('review_request_invalid');
  const op=value.operation,context=op==='capabilities'?[]:op==='claim_ready'?['owner_id']:mode==='batch'?['batch_id','owner_id']:['run_id'];
  if(!keys(value,['protocol','operation',...context,...operations[op]],op==='find_collaborators'?['suspects']:[])||context.some(key=>!uuid(value[key])))throw local('review_request_invalid');
  const validHosts=hosts=>Array.isArray(hosts)&&hosts.length>=1&&hosts.length<=64&&
    hosts.every(item=>keys(item,['stream_id','host_revision'])&&uuid(item.stream_id)&&md5(item.host_revision))&&new Set(hosts.map(item=>item.stream_id)).size===hosts.length;
  const validQuery=(query,identity=false)=>{
    if(!keys(query,['table','columns',...(identity?['terms','fields','match']:['where'])],['limit','after',...(identity?['where','case_sensitive']:[])])||
      !readTables.has(query.table)||!Array.isArray(query.columns)||!query.columns.length||query.columns.length>32||!query.columns.every(identifier)||
      new Set(query.columns).size!==query.columns.length||(own(query,'limit')&&(!Number.isInteger(query.limit)||query.limit<1||query.limit>64))||
      (own(query,'after')&&query.after!==null&&!uuid(query.after)))return false;
    const predicates=query.where??[];let binds=0;
    if(!Array.isArray(predicates)||(!identity&&!predicates.length)||predicates.length>8)return false;
    for(const predicate of predicates){
      if(predicate?.op==='in'){
        if(!keys(predicate,['column','op','values'])||!identifier(predicate.column)||!Array.isArray(predicate.values)||!predicate.values.length||predicate.values.length>64||!predicate.values.every(scalar))return false;
        binds+=predicate.values.length;
      }else{
        if(!keys(predicate,['column','op','value'])||!identifier(predicate.column)||!['eq','lt','lte','gt','gte'].includes(predicate.op)||!scalar(predicate.value))return false;binds++;
      }
    }
    return binds+(identity&&Array.isArray(query.terms)?query.terms.length:0)<=80&&(!identity||(Array.isArray(query.terms)&&query.terms.length>=1&&query.terms.length<=4&&query.terms.every(term=>text(term,512))&&
      own(identityFields,query.table)&&Array.isArray(query.fields)&&query.fields.length>=1&&query.fields.length<=9&&new Set(query.fields).size===query.fields.length&&query.fields.every(field=>identityFields[query.table].includes(field))&&['exact','contains'].includes(query.match)&&
      (!own(query,'case_sensitive')||typeof query.case_sensitive==='boolean')));
  };
  const nonempty=value=>plain(value)&&Object.keys(value).length>0&&Object.entries(value).every(([key,item])=>identifier(key)&&scalar(item)&&(typeof item!=='string'||item.length<=1048576));
  const validMutation=item=>{
    if(!keys(item,['table','operation'],['key','values','expected'])||!writeTables.has(item.table))return false;
    if(item.operation==='insert')return nonempty(item.values)&&!own(item,'key')&&!own(item,'expected');
    return ['update','delete'].includes(item.operation)&&nonempty(item.key)&&nonempty(item.expected)&&
      (item.operation==='update'?nonempty(item.values)&&Object.keys(item.values).every(key=>own(item.expected,key)):!own(item,'values'));
  };
  const timestamp=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value));
  const validEvent=event=>keys(event,['id','slug','title','detection_method'],['event_tag','starts_at','ends_at'])&&uuid(event.id)&&text(event.slug,120)&&text(event.title,100)&&event.detection_method==='collab_overlap'&&
    (!own(event,'event_tag')||event.event_tag===null||(typeof event.event_tag==='string'&&event.event_tag.length<=100))&&
    ['starts_at','ends_at'].every(key=>!own(event,key)||event[key]===null||timestamp(event[key]));
  const validMembers=members=>Array.isArray(members)&&members.length>=1&&members.length<=64&&members.every(member=>
    keys(member,['stream_id','expected_event_id','expected_added_reason','expected_added_at'])&&uuid(member.stream_id)&&
    (member.expected_event_id===null||uuid(member.expected_event_id))&&(member.expected_added_reason===null||(typeof member.expected_added_reason==='string'&&member.expected_added_reason.length<=1024))&&
    (member.expected_added_at===null||timestamp(member.expected_added_at)))&&new Set(members.map(member=>member.stream_id)).size===members.length;
  const validTwitch=evidence=>{
    if(!keys(evidence,['host_id','external_id','broadcaster_id','broadcast_id','handle','started_at','observed_at','expected_updated_at','title','thumbnail_url'])||
      !uuid(evidence.host_id)||!uuid(evidence.external_id)||!['broadcaster_id','broadcast_id'].every(key=>typeof evidence[key]==='string'&&/^\d{1,32}$/.test(evidence[key]))||
      typeof evidence.handle!=='string'||!/^[A-Za-z0-9_]{1,25}$/.test(evidence.handle)||!timestamp(evidence.started_at)||!timestamp(evidence.observed_at)||
      (evidence.expected_updated_at!==null&&!timestamp(evidence.expected_updated_at))||typeof evidence.title!=='string'||evidence.title.length>512||
      !text(evidence.thumbnail_url,2048))return false;
    try{const url=new URL(evidence.thumbnail_url);return url.protocol==='https:'&&!url.username&&!url.password;}catch{return false;}
  };
  if((op==='read'&&!validQuery(value.query))||(op==='lookup_identities'&&!validQuery(value.query,true))||
    (op==='find_collaborators'&&(!uuid(value.stream_id)||(own(value,'suspects')&&(!Array.isArray(value.suspects)||value.suspects.length>2||!value.suspects.every(uuid)))))||
    (['mutate','create_event','upsert_twitch'].includes(op)&&!validHosts(value.hosts))||
    (op==='mutate'&&(!Array.isArray(value.mutations)||!value.mutations.length||value.mutations.length>48||!value.mutations.every(validMutation)))||
    (op==='create_event'&&(!validEvent(value.event)||!validMembers(value.members)))||
    (op==='upsert_twitch'&&!validTwitch(value.evidence))||(op==='finish'&&typeof value.succeeded!=='boolean')||
    (op==='classification'&&(!uuid(value.stream_id)||!md5(value.host_revision)||!md5(value.expected_revision)||!text(value.reason,400)||
      !keys(value.value,['stream_type','game_canonical','resolved_topic_slug'])||!text(value.value.stream_type,40)||
      !['game_canonical','resolved_topic_slug'].every(key=>value.value[key]===null||(typeof value.value[key]==='string'&&value.value[key].length<=200)))))throw local('review_request_invalid');
  return {bytes,owner_id:mode==='batch'?value.owner_id:undefined};
}

/** No import-time I/O. Injected transport methods are for isolated tests;
 * production uses only Node standard-library CONNECT, TLS and HTTPS methods.
 * The returned string is the complete validated success envelope, unchanged.
 */
export async function requestPostgresReview(input,options={}){
  const started=performance.now(),config=configuration(options),{spec,endpoint,proxy,proxyAuthorization,token}=config;
  const {bytes:body,owner_id}=requestInput(input,spec,options.mode),{signal,ca}=options;
  if(signal?.aborted)throw local('review_cancelled');
  const remaining=config.deadlineMs-(performance.now()-started);
  if(remaining<=0)throw local('review_deadline');
  const transport={httpRequest,httpsRequest,tlsConnect,...options.transport};
  return new Promise((resolve,reject)=>{
    let req,proxyReq,res,target,tunnel,agent,timer,settled=false,dispatched=false;
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);res?.destroy();req?.destroy();agent?.destroy();target?.destroy();tunnel?.destroy();proxyReq?.destroy();};
    const fail=(code,status,outcome=dispatched?'unknown':'not_attempted')=>{
      if(settled)return;settled=true;cleanup();reject(new PostgresReviewClientError(code,outcome,status,dispatched?owner_id:undefined));
    };
    const cancel=()=>fail(signal?.reason==='review_deadline'?'review_deadline':'review_cancelled');
    function response(received){
      res=received;if(settled){res.destroy();return;}
      if(res.headers['content-type']?.split(';',1)[0]?.trim().toLowerCase()!=='application/json'||
        (res.headers['content-encoding']!==undefined&&res.headers['content-encoding']!=='identity')||
        Number(res.headers['content-length'])>spec.responseBytes){fail('review_response_invalid',res.statusCode);return;}
      let size=0;const chunks=[];
      res.on('aborted',()=>fail('review_response_incomplete',res.statusCode));res.on('error',()=>fail('review_transport_failed',res.statusCode));
      res.on('data',part=>{size+=part.length;if(size>spec.responseBytes){fail('review_response_limit',res.statusCode);return;}chunks.push(part);});
      res.on('end',()=>{
        if(settled)return;let value;const wire=Buffer.concat(chunks);
        try{value=parse(wire);}catch{fail('review_response_invalid',res.statusCode);return;}
        if(!res.complete){fail('review_response_incomplete',res.statusCode);return;}
        if(res.statusCode!==200){
          const disabled=options.mode==='batch'?'cursor_reviewer_disabled':'scheduled_reviewer_disabled';
          if(keys(value,['error'])&&typeof value.error==='string'&&(rejections.get(res.statusCode)?.includes(value.error)||(res.statusCode===503&&value.error===disabled)))fail(value.error,res.statusCode,'rejected');
          else fail('review_outcome_unknown',res.statusCode);
          return;
        }
        if(!plain(value)||Object.keys(value).length!==2||value.protocol!==spec.protocol||!Object.hasOwn(value,'result')){fail('review_response_invalid',res.statusCode);return;}
        settled=true;cleanup();resolve(wire.toString('utf8'));
      });
    }
    function post(socket){
      if(settled)return;
      try{
        agent=new HttpsAgent({keepAlive:false,maxSockets:1,proxyEnv:{}});agent.createConnection=()=>socket;
        req=transport.httpsRequest(endpoint,{method:'POST',agent,rejectUnauthorized:true,maxHeaderSize:8192,
          headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json','accept-encoding':'identity','content-length':String(body.length),connection:'close'}},response);
        req.on('error',()=>fail('review_transport_failed'));
        dispatched=true;req.end(body);
      }catch{fail('review_transport_failed');}
    }
    function secure(socket){
      if(settled){socket?.destroy();return;}
      try{
        const hostname=host(endpoint);
        target=transport.tlsConnect({host:hostname,port:Number(endpoint.port||443),...(socket?{socket}:{}),
          servername:isIP(hostname)?undefined:hostname,rejectUnauthorized:true,...(ca===undefined?{}:{ca}),ALPNProtocols:['http/1.1']});
        target.on('error',()=>fail('review_tls_failed'));target.once('secureConnect',()=>{if(!target.authorized){fail('review_tls_failed');return;}post(target);});
      }catch{fail('review_tls_failed');}
    }
    try{
      signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted){cancel();return;}
      timer=setTimeout(()=>fail('review_deadline'),remaining);
      if(!proxy){secure();return;}
      const hostname=host(proxy),authority=endpoint.host+(endpoint.port?'':':443');
      proxyReq=(proxy.protocol==='https:'?transport.httpsRequest:transport.httpRequest)(proxy,{
        method:'CONNECT',path:authority,agent:false,rejectUnauthorized:true,maxHeaderSize:8192,
        servername:isIP(hostname)?undefined:hostname,...(ca===undefined?{}:{ca}),
        headers:{host:authority,...(proxyAuthorization?{'proxy-authorization':proxyAuthorization}:{})}});
      proxyReq.on('error',()=>fail('review_proxy_failed'));
      proxyReq.on('response',()=>fail('review_proxy_failed'));
      proxyReq.once('connect',(received,socket,head)=>{tunnel=socket;tunnel.on('error',()=>fail('review_proxy_failed'));if(received.statusCode!==200||head.length){fail('review_proxy_failed');return;}secure(socket);});
      proxyReq.end();
    }catch{fail('review_transport_failed');}
  });
}

async function stdinBytes(signal){
  const chunks=[];let size=0;
  const cancelled=()=>local(signal.reason==='review_deadline'?'review_deadline':'review_cancelled');
  const cancel=()=>process.stdin.destroy(cancelled());
  const timer=setTimeout(()=>process.stdin.destroy(local('review_stdin_deadline')),5000);
  signal.addEventListener('abort',cancel,{once:true});
  try{
    if(signal.aborted)throw cancelled();
    for await(const part of process.stdin){size+=part.length;if(size>REQUEST_BYTES)throw local('review_request_limit');chunks.push(part);}
    return Buffer.concat(chunks);
  }catch(error){throw error instanceof PostgresReviewClientError?error:local('review_request_invalid');}
  finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}
async function main(){
  const started=performance.now(),controller=new AbortController(),cancel=()=>controller.abort();
  const timer=setTimeout(()=>controller.abort('review_deadline'),DEADLINE_MS);
  process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  try{
    const args=process.argv.slice(2);
    if(args.length!==2||args[0]!=='--mode'||!Object.hasOwn(specs,args[1]))throw local('review_arguments_not_allowed');
    const options={mode:args[1],environment:process.env,signal:controller.signal};configuration(options);
    const input=await stdinBytes(controller.signal);
    const wire=await requestPostgresReview(input,{...options,deadlineMs:Math.max(1,Math.floor(DEADLINE_MS-(performance.now()-started)))});
    const completedOwner=options.mode==='batch'?parse(input).owner_id:undefined;
    try{
      const remaining=Math.floor(DEADLINE_MS-(performance.now()-started));if(remaining<=0)throw Error();
      await writeReviewOutput(process.stdout,wire+'\n',{signal:controller.signal,deadlineMs:Math.min(5000,remaining)});
    }
    catch{throw new PostgresReviewClientError('review_output_failed','unknown',undefined,completedOwner);}
  }catch(error){
    const safe=error instanceof PostgresReviewClientError?error:new PostgresReviewClientError('review_outcome_unknown','unknown');
    process.stderr.write(JSON.stringify(safe.toJSON())+'\n');process.exitCode=safe.outcome==='not_attempted'?2:safe.outcome==='rejected'?1:3;
  }finally{clearTimeout(timer);process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
