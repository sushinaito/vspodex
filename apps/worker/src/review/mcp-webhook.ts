import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import type {ClientRequest} from 'node:http';
import {request} from 'node:https';
import type {RequestOptions} from 'node:https';
import {isIP} from 'node:net';

export type ReviewWebhookEvent={
  eventId:string;name:string;timestamp:string;data:Record<string,unknown>;cursor:null;
};
export type ReviewWebhookOptions={timeoutMs?:number};
export type ReviewWebhookReason='invalid_input'|'unsafe_destination'|'dns_failed'|
  'timeout'|'transport_failed'|'redirect'|'http_rejected'|'response_limit'|'challenge_failed';
export type ReviewWebhookReceipt={
  status:'accepted'|'verified'|'failed';reason?:ReviewWebhookReason;
  attempted:boolean;body_bytes:number;response_bytes:number;http_status?:number;retry:false;
};

const BODY_LIMIT=1024,RESPONSE_LIMIT=4096,DEADLINE_LIMIT=10000;
const identifier=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const timestamp=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
type Address={address:string;family:4|6};
type State={attempted:boolean;body_bytes:number;response_bytes:number;http_status?:number};
class SafeFailure extends Error{constructor(readonly reason:ReviewWebhookReason){super(reason);}}
const fail=(reason:ReviewWebhookReason):never=>{throw new SafeFailure(reason);};
const receipt=(state:State,status:ReviewWebhookReceipt['status'],reason?:ReviewWebhookReason):ReviewWebhookReceipt=>
  ({status,...(reason?{reason}:{}),...state,retry:false});

function plainRecord(value:unknown):value is Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const prototype=Object.getPrototypeOf(value);
  return (prototype===Object.prototype||prototype===null)&&Reflect.ownKeys(value).every(key=>
    typeof key==='string'&&'value' in Object.getOwnPropertyDescriptor(value,key)!);
}
function exactKeys(value:Record<string,unknown>,keys:string[]):boolean{
  return Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
function jsonValue(value:unknown,depth=0,budget={nodes:0,bytes:0}):boolean{
  if(++budget.nodes>256||depth>8)return false;
  if(value===null||typeof value==='boolean')return true;
  if(typeof value==='number')return Number.isFinite(value);
  if(typeof value==='string')return (budget.bytes+=Buffer.byteLength(value))<=BODY_LIMIT;
  if(Array.isArray(value))return value.length<=64&&Object.keys(value).length===value.length&&
    value.every(item=>jsonValue(item,depth+1,budget));
  if(!plainRecord(value)||Object.keys(value).length>64)return false;
  return Object.entries(value).every(([key,item])=>(budget.bytes+=Buffer.byteLength(key))<=BODY_LIMIT&&jsonValue(item,depth+1,budget));
}
function signingKey(secret:string):Buffer{
  if(typeof secret!=='string'||secret.length>94||!secret.startsWith('whsec_'))return fail('invalid_input');
  const encoded=secret.slice(6);
  if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))return fail('invalid_input');
  const bytes=Buffer.from(encoded,'base64');
  if(bytes.length<24||bytes.length>64||bytes.toString('base64')!==encoded)return fail('invalid_input');
  return bytes;
}
function callbackUrl(callback:string):URL{
  if(typeof callback!=='string'||callback.length>2048||/[\x00-\x20\x7f]/.test(callback)||callback.includes('#'))return fail('invalid_input');
  let url:URL;try{url=new URL(callback);}catch{return fail('invalid_input');}
  if(url.protocol!=='https:'||url.username||url.password||!url.hostname||
    /^https:\/\/[^/?#]*@/i.test(callback)||url.hostname.length>253)return fail('invalid_input');
  return url;
}
function ipv4(address:string):number{
  return address.split('.').reduce((number,part)=>(number*256)+Number(part),0)>>>0;
}
function ipv4Within(address:number,base:string,bits:number):boolean{
  const mask=(0xffffffff<<(32-bits))>>>0;return ((address&mask)>>>0)===((ipv4(base)&mask)>>>0);
}
function ipv6(address:string):bigint{
  const [first,last]=address.split('::'),left=first?first.split(':'):[],right=last?last.split(':'):[];
  const pieces=address.includes('::')?[...left,...Array<string>(8-left.length-right.length).fill('0'),...right]:left;
  return pieces.reduce((number,part)=>(number<<16n)|BigInt(parseInt(part,16)),0n);
}
function ipv6Within(address:bigint,base:string,bits:number):boolean{
  const shift=BigInt(128-bits);return (address>>shift)===(ipv6(base)>>shift);
}
function publicAddress(address:string,family:number):address is string{
  if(typeof address!=='string'||address.includes('%')||isIP(address)!==family)return false;
  if(family===4){
    const number=ipv4(address);
    return ![['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
      ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],
      ['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],
      ['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]].some(([base,bits])=>ipv4Within(number,base as string,bits as number));
  }
  if(family!==6||address.includes('.'))return false;
  const number=ipv6(address);
  // Conservative global-unicast allow range. Protocol allocations, transition
  // mechanisms and documentation ranges are not acceptable callback targets.
  return ipv6Within(number,'2000::',3)&&!ipv6Within(number,'2001::',23)&&
    !ipv6Within(number,'2001:db8::',32)&&!ipv6Within(number,'2002::',16)&&
    !ipv6Within(number,'3ffe::',16)&&!ipv6Within(number,'3fff::',20);
}
async function destination(hostname:string):Promise<Address>{
  const literal=isIP(hostname);
  let answers:{address:string;family:number}[];
  try{answers=literal?[{address:hostname,family:literal}]:await lookup(hostname,{all:true,verbatim:true});}
  catch{return fail('dns_failed');}
  if(!Array.isArray(answers)||!answers.length||answers.length>16||answers.some(answer=>
    !answer||!publicAddress(answer.address,answer.family)))return fail('unsafe_destination');
  return answers[0]! as Address;
}
function optionsDeadline(options:ReviewWebhookOptions|undefined):number{
  if(options!==undefined&&(!plainRecord(options)||Object.keys(options).some(key=>key!=='timeoutMs')))return fail('invalid_input');
  const milliseconds=options?.timeoutMs??DEADLINE_LIMIT;
  if(!Number.isInteger(milliseconds)||milliseconds<1||milliseconds>DEADLINE_LIMIT)return fail('invalid_input');
  return milliseconds;
}

// No route/default worker composition imports this module. The caller owns
// authenticated subscription binding, expiry/refresh, budgets and attempt logs.
async function deliver(callback:string,secret:string,subscriptionId:string,
  id:string,body:Buffer,options:ReviewWebhookOptions|undefined,challenge?:string):Promise<ReviewWebhookReceipt>{
  const state:State={attempted:false,body_bytes:body.length,response_bytes:0};
  let url:URL,key:Buffer,timeout:number;
  try{
    url=callbackUrl(callback);key=signingKey(secret);timeout=optionsDeadline(options);
    if(typeof subscriptionId!=='string'||!identifier.test(subscriptionId)||!identifier.test(id)||body.length>BODY_LIMIT)return fail('invalid_input');
  }catch(error){return receipt(state,'failed',error instanceof SafeFailure?error.reason:'invalid_input');}
  const hostname=url.hostname.replace(/^\[|\]$/g,''),deadline=performance.now()+timeout;
  const signedAt=String(Math.floor(Date.now()/1000));
  const signature=createHmac('sha256',key).update(`${id}.${signedAt}.`).update(body).digest('base64');
  key.fill(0);
  return new Promise<ReviewWebhookReceipt>(resolve=>{
    let finished=false,active:ClientRequest|undefined;
    const finish=(status:ReviewWebhookReceipt['status'],reason?:ReviewWebhookReason)=>{
      if(finished)return;finished=true;clearTimeout(timer);
      if(status==='failed')active?.destroy();resolve(receipt(state,status,reason));
    };
    const timer=setTimeout(()=>finish('failed','timeout'),timeout);
    void (async()=>{
      const address=await destination(hostname);
      if(finished||performance.now()>=deadline){finish('failed','timeout');return;}
      state.attempted=true;
      const requestOptions:RequestOptions&{autoSelectFamily:false}={protocol:'https:',hostname,port:url.port||443,path:url.pathname+url.search,
        method:'POST',servername:hostname,agent:false,autoSelectFamily:false,rejectUnauthorized:true,
        lookup:(_name,_lookupOptions,done)=>done(null,address.address,address.family),
        headers:{host:url.host,'content-type':'application/json','content-length':body.length,
          connection:'close','webhook-id':id,'webhook-timestamp':signedAt,
          'webhook-signature':`v1,${signature}`,'X-MCP-Subscription-Id':subscriptionId}};
      active=request(requestOptions,response=>{
        if(finished){response.destroy();return;}
        const status=response.statusCode;
        if(!status||status<100||status>599){response.destroy();finish('failed','transport_failed');return;}
        state.http_status=status;
        if(status>=300&&status<400){response.destroy();finish('failed','redirect');return;}
        if(status<200||status>=300){response.destroy();finish('failed','http_rejected');return;}
        const declared=response.headers['content-length'];
        if(declared!==undefined&&(!/^\d{1,10}$/.test(declared)||Number(declared)>RESPONSE_LIMIT)){
          response.destroy();finish('failed','response_limit');return;
        }
        const chunks:Buffer[]=[];
        response.on('data',(chunk:Buffer)=>{
          if(finished)return;state.response_bytes+=chunk.length;
          if(state.response_bytes>RESPONSE_LIMIT){finish('failed','response_limit');response.destroy();return;}
          chunks.push(chunk);
        });
        response.once('error',()=>finish('failed','transport_failed'));
        response.once('aborted',()=>finish('failed','transport_failed'));
        response.once('end',()=>{
          if(finished)return;
          if(performance.now()>=deadline){finish('failed','timeout');return;}
          if(challenge===undefined){finish('accepted');return;}
          try{
            const parsed:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if(!plainRecord(parsed)||!exactKeys(parsed,['challenge'])||typeof parsed.challenge!=='string')return finish('failed','challenge_failed');
            const expected=Buffer.from(challenge),received=Buffer.from(parsed.challenge),padded=Buffer.alloc(expected.length);
            received.copy(padded,0,0,expected.length);
            const matches=timingSafeEqual(expected,padded)&&received.length===expected.length;
            finish(matches?'verified':'failed',matches?undefined:'challenge_failed');
          }catch{finish('failed','challenge_failed');}
        });
      });
      active.once('error',()=>finish('failed','transport_failed'));active.end(body);
    })().catch(error=>finish('failed',error instanceof SafeFailure?error.reason:'transport_failed'));
  });
}

/** One signed delivery. Accepted is transport acknowledgement, not run completion. */
export async function sendReviewWebhook(callback:string,secret:string,subscriptionId:string,
  event:ReviewWebhookEvent,options?:ReviewWebhookOptions):Promise<ReviewWebhookReceipt>{
  try{
    if(!plainRecord(event)||!exactKeys(event,['eventId','name','timestamp','data','cursor'])||
      typeof event.eventId!=='string'||!identifier.test(event.eventId)||typeof event.name!=='string'||!identifier.test(event.name)||
      typeof event.timestamp!=='string'||!timestamp.test(event.timestamp)||!Number.isFinite(Date.parse(event.timestamp))||
      event.cursor!==null||!plainRecord(event.data)||!jsonValue(event.data))return fail('invalid_input');
    const body=Buffer.from(JSON.stringify(event));
    return await deliver(callback,secret,subscriptionId,event.eventId,body,options);
  }catch{return receipt({attempted:false,body_bytes:0,response_bytes:0},'failed','invalid_input');}
}

/** Fresh internally generated verification, one attempt and no reusable challenge. */
export async function verifyReviewCallback(callback:string,secret:string,subscriptionId:string,
  options?:ReviewWebhookOptions):Promise<ReviewWebhookReceipt>{
  try{
    const challenge=randomBytes(32).toString('base64url'),id='verification_'+randomBytes(16).toString('hex');
    const body=Buffer.from(JSON.stringify({type:'verification',challenge}));
    return await deliver(callback,secret,subscriptionId,id,body,options,challenge);
  }catch{return receipt({attempted:false,body_bytes:0,response_bytes:0},'failed','invalid_input');}
}
