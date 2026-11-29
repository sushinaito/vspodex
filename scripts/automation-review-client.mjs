// Shared standard-library HTTPS transport for fixed reviewer clients.
import {request as httpsRequest} from 'node:https';

export function createReviewClient(spec){
const PROTOCOL=spec.protocol;
const REQUEST_BYTES=1049600,RESPONSE_BYTES=spec.responseBytes,DEADLINE_MS=20000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const operations=spec.operations;
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(object,key)=>Object.hasOwn(object,key);
const uuid=value=>typeof value==='string'&&UUID.test(value);
class CursorClientError extends Error {
  constructor(code,outcome,status){super(code);this.name='CursorClientError';this.outcome=outcome;this.status=status;}
  toJSON(){return {error:this.message,outcome:this.outcome,retry:false,...(this.status===undefined?{}:{status:this.status})};}
}
const local=code=>new CursorClientError(code,'not_attempted');

function parse(bytes){
  const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  const check=(value,depth)=>{
    if(depth>64)throw Error('depth');
    if(typeof value==='string'&&(/[\uD800-\uDFFF]/u.test(value)||value.includes('\0')))throw Error('text');
    if(typeof value==='number'&&(!Number.isFinite(value)||(Number.isInteger(value)&&!Number.isSafeInteger(value))))throw Error('number');
    if(value!==null&&typeof value==='object')for(const [key,item]of Object.entries(value)){check(key,depth+1);check(item,depth+1);}
  };
  check(value,0);return value;
}
function configuration({url,token,deadlineMs=DEADLINE_MS}={}){
  // Do not start an automation with globally disabled certificate checks.
  // The request also independently requires verification for library callers.
  if(process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw local('review_configuration_invalid');
  let endpoint;
  try{if(typeof url!=='string'||url.length>2048)throw Error();endpoint=new URL(url);}catch{throw local('review_configuration_invalid');}
  if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!==spec.path||
    typeof token!=='string'||!/^[\x21-\x7e]{32,512}$/.test(token)||!Number.isInteger(deadlineMs)||deadlineMs<1||deadlineMs>DEADLINE_MS)throw local('review_configuration_invalid');
  return {endpoint,token,deadlineMs};
}
function requestInput(input){
  if(!(input instanceof Uint8Array)||input.byteLength>REQUEST_BYTES)throw local('review_request_limit');
  // Copy before any asynchronous work; the caller cannot rewrite an admitted
  // operation while DNS/TLS is pending. Send these exact bytes, not a lossy
  // JSON parse/stringify of numeric audit data or timestamp strings.
  const bytes=Buffer.from(input);let value;
  try{value=parse(bytes);}catch{throw local('review_request_invalid');}
  if(!plain(value)||value.protocol!==PROTOCOL||typeof value.operation!=='string'||!own(operations,value.operation))throw local('review_request_invalid');
  const op=value.operation,owned=spec.owned&&op!=='capabilities';
  const allowed=['protocol','operation',...(owned?['batch_id','owner_id']:[]),...operations[op]];
  if(Object.keys(value).some(key=>!allowed.includes(key))||(owned&&(!uuid(value.batch_id)||!uuid(value.owner_id))))throw local('review_request_invalid');
  if((['read','lookup_identities'].includes(op)&&!plain(value.query))||
    (op==='upsert_twitch'&&!plain(value.evidence))||
    (op==='finish'&&typeof value.succeeded!=='boolean')||
    (op==='mutate'&&(!Array.isArray(value.mutations)||value.mutations.length<1||value.mutations.length>48||value.mutations.some(v=>!plain(v))))||
    (op==='create_event'&&(!plain(value.event)||!Array.isArray(value.members)||value.members.length<1||value.members.length>64||value.members.some(v=>!plain(v))))||
    (op==='party_recheck'&&(!uuid(value.stream_id)||!uuid(value.external_id)||!uuid(value.peer_id)||(!spec.owned&&!uuid(value.run_id))))||
    (op==='find_collaborators'&&(!uuid(value.stream_id)||(!spec.owned&&!uuid(value.run_id))||(own(value,'suspects')&&(!Array.isArray(value.suspects)||value.suspects.length>2||value.suspects.some(v=>!uuid(v)))))))throw local('review_request_invalid');
  return bytes;
}
const rejections=new Map([
  [400,['invalid_request','invalid_review_operation']],[401,['unauthorized']],
  [403,['origin_not_allowed','review_report_only']],[405,['post_required']],
  [413,['request_limit']],[415,['json_required']],[429,['review_busy; defer']],
  [503,[spec.disabledError]],[404,['review_path_invalid']],
]);

/** One explicit request, no capability probe/retry/redirect/pagination. A result
 * is only a protocol receipt: finish(false) acknowledged true is still failed
 * work; an unavailable claim or false finish never implies review completion.
 * The raw validated success envelope is returned without rewriting its bytes.
 */
async function requestCursorReview(input,options={}){
  const {endpoint,token,deadlineMs}=configuration(options),body=requestInput(input),{signal}=options;
  if(signal?.aborted)throw local('review_cancelled');
  return new Promise((resolve,reject)=>{
    let req,res,timer,settled=false,dispatched=false;
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);};
    const fail=(code,status,outcome=dispatched?'unknown':'not_attempted')=>{
      if(settled)return;settled=true;cleanup();res?.destroy();req?.destroy();reject(new CursorClientError(code,outcome,status));
    };
    const cancel=()=>fail('review_cancelled');
    try{
      // Explicit TLS verification also overrides NODE_TLS_REJECT_UNAUTHORIZED.
      // Native https does not read HTTP(S)_PROXY or follow HTTP redirects.
      req=httpsRequest(endpoint,{method:'POST',agent:false,rejectUnauthorized:true,maxHeaderSize:8192,
        headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json','accept-encoding':'identity','content-length':String(body.length)}},response=>{
        res=response;
        if(res.headers['content-type']?.split(';',1)[0]?.trim().toLowerCase()!=='application/json'||
          (res.headers['content-encoding']!==undefined&&res.headers['content-encoding']!=='identity')||
          Number(res.headers['content-length'])>RESPONSE_BYTES){fail('review_response_invalid',res.statusCode);return;}
        let bytes=0;const chunks=[];
        res.on('aborted',()=>fail('review_response_incomplete',res.statusCode));
        res.on('error',()=>fail('review_transport_failed',res.statusCode));
        res.on('data',part=>{bytes+=part.length;if(bytes>RESPONSE_BYTES){fail('review_response_limit',res.statusCode);return;}chunks.push(part);});
        res.on('end',()=>{
          if(settled)return;
          const wire=Buffer.concat(chunks);let value;
          try{value=parse(wire);}catch{fail('review_response_invalid',res.statusCode);return;}
          if(res.statusCode!==200){
            if(plain(value)&&Object.keys(value).length===1&&typeof value.error==='string'&&rejections.get(res.statusCode)?.includes(value.error))fail(value.error,res.statusCode,'rejected');
            else fail('review_outcome_unknown',res.statusCode);
            return;
          }
          if(!plain(value)||Object.keys(value).length!==2||value.protocol!==PROTOCOL||!own(value,'result')){fail('review_response_invalid',res.statusCode);return;}
          settled=true;cleanup();resolve(wire.toString('utf8'));
        });
      });
      req.on('error',()=>fail('review_transport_failed'));
      signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted){cancel();return;}
      timer=setTimeout(()=>fail('review_deadline'),deadlineMs);
      dispatched=true;req.end(body);
    }catch{fail('review_transport_failed');}
  });
}

async function stdinBytes(signal){
  const chunks=[];let bytes=0;
  const cancel=()=>process.stdin.destroy(local('review_cancelled'));
  const timer=setTimeout(()=>process.stdin.destroy(local('review_stdin_deadline')),5000);
  signal.addEventListener('abort',cancel,{once:true});
  try{
    if(signal.aborted)throw local('review_cancelled');
    for await(const part of process.stdin){bytes+=part.length;if(bytes>REQUEST_BYTES)throw local('review_request_limit');chunks.push(part);}
    return Buffer.concat(chunks);
  }catch(error){throw error instanceof CursorClientError?error:local('review_request_invalid');}
  finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}
async function main(){
  const controller=new AbortController(),cancel=()=>controller.abort();
  process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  try{
    if(process.argv.length!==2)throw local('review_arguments_not_allowed');
    const options={url:process.env[spec.urlEnv],token:process.env[spec.tokenEnv],signal:controller.signal};
    configuration(options);
    const input=await stdinBytes(controller.signal),wire=await requestCursorReview(input,options);
    process.stdout.write(wire+'\n');
  }catch(error){
    const safe=error instanceof CursorClientError?error:new CursorClientError('review_outcome_unknown','unknown');
    process.stderr.write(JSON.stringify(safe.toJSON())+'\n');process.exitCode=safe.outcome==='not_attempted'?2:safe.outcome==='rejected'?1:3;
  }finally{process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);}
}
return {request:requestCursorReview,main,Error:CursorClientError};
}
