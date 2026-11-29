import {createHash} from 'node:crypto';
import type {McpOAuthPrincipal,McpOAuthSession} from './mcp-oauth';
import {sendReviewWebhook,verifyReviewCallback,type ReviewWebhookEvent,type ReviewWebhookReceipt} from './mcp-webhook';

export type ReviewerEventRole='batch'|'scheduled';
export interface ReviewerEventSource {commit:string;runtimeManifestSha256:string;bootstrapSha256:string;}
export interface ReviewEventSubscription {
  role:ReviewerEventRole;id:string;identity:McpOAuthPrincipal;session:McpOAuthSession;source:ReviewerEventSource;
  authorizationRevision:string;callback:string;secret:string;version:number;issuedAt:number;expiresAt:number;
}
export interface VerificationReservationInput {
  role:ReviewerEventRole;id:string;identity:McpOAuthPrincipal;session:McpOAuthSession;source:ReviewerEventSource;
  authorizationRevision:string;callback:string;secretDigest:string;ttlMs:number;now:number;
}
export interface VerifiedSubscriptionInput extends VerificationReservationInput {
  reservationId:string;expectedVersion:number|null;secret:string;expiresAt:number;
}
export interface OwnedUnsubscribeInput {role:ReviewerEventRole;id:string;identity:McpOAuthPrincipal;now:number;}
export interface DeliveryReservationInput {
  role:ReviewerEventRole;id:string;identity:McpOAuthPrincipal;session:McpOAuthSession;source:ReviewerEventSource;
  authorizationRevision:string;version:number;slot:string;event:ReviewWebhookEvent;now:number;
}
export interface DeliveryCompletionInput {
  role:ReviewerEventRole;reservationId:string;slot:string;eventId:string;version:number;now:number;
  outcome:'accepted'|'retryable'|'rejected'|'unknown'|'blocked';receipt?:ReviewWebhookReceipt;
}
/** Required future adapter contract, not a persistence/encryption implementation.
 * Each operation uses atomic CAS with its own authoritative clock sampled after
 * locks. UTC budgets never reset on reapply/restart/unsubscribe or clock rollback.
 * There is one role row, monotonic generations, encrypted URL/secret at rest.
 */
export interface PersistentReviewerEventStore {
  persistence:'durable';encryptedCredentials:true;
  /** Max4 verification attempts/role/UTCday, >=10m apart, one live <=30s
   * reservation. Reject another subscription ID for the occupied role. Bind
   * candidate identity/session/revision/source/secret digest and old version. */
  beginVerification(input:VerificationReservationInput):Promise<
    {status:'reserved';reservationId:string;reservedAt:number;expectedVersion:number|null}|
    {status:'denied';reason?:'limit'|'conflict'}>;
  /** Fresh verified callback only; exact reservation/generation and expiry<=24h.
   * Persist all identity/session/revision/source fields and encrypted credentials.
   * Atomically recheck the authoritative issuer session and current consent
   * revision inside the CAS transaction, not only the submitted revision string.
   * Failed/unknown acknowledgement cannot be treated as committed. */
  commitSubscription(input:VerifiedSubscriptionInput):Promise<{status:'committed';subscription:ReviewEventSubscription}|{status:'denied'}>;
  readSubscription(role:ReviewerEventRole):Promise<ReviewEventSubscription|null>;
  /** Same owner/client/resource only; invalidate live reservations atomically.
   * Retain verification/slot budgets and monotonic version across recreation. */
  removeSubscription(input:OwnedUnsubscribeInput):Promise<boolean>;
  /** Persist exact serialized event bytes and stable ID before returning.
   * Current fixed slot first5m only; same unexpired subscription/generation;
   * max3 attempts/slot >=30s apart; one in-flight; reject terminal/unknown or
   * changed source/body. Retries require a known retryable completion. */
  reserveDelivery(input:DeliveryReservationInput):Promise<
    {status:'reserved';reservationId:string;attempt:number;event:ReviewWebhookEvent}|{status:'denied'}>;
  /** Final CAS after authorization recheck: exact active generation/revision,
   * expiry and slot window; transition durably to dispatching. Dispatching
   * remains non-replayable when completion acknowledgement is lost. Recheck
   * actual issuer session/consent activity and its current generation atomically
   * inside this transaction; comparing supplied/stored revisions alone is not
   * authoritative. Revocation after dispatch cannot retroactively cancel HTTP. */
  confirmDelivery(input:DeliveryReservationInput&{reservationId:string}):Promise<boolean>;
  completeDelivery(input:DeliveryCompletionInput):Promise<boolean>;
}
export type ReviewerEventAuthorization={active:true;revision:string}|{active:false};
export interface ReviewerEventCoordinatorOptions {
  role:ReviewerEventRole;identity:McpOAuthPrincipal;source:ReviewerEventSource;store:PersistentReviewerEventStore;
  authorize:(session:McpOAuthSession)=>Promise<ReviewerEventAuthorization>;now?:()=>number;
}
export type ReviewerEventDeliveryReceipt={
  status:'not_due'|'unsubscribed'|'blocked'|'accepted'|'rejected'|'unknown';
  reason?:'unauthorized'|'store_unavailable'|'invalid_subscription'|'reservation_denied'|'completion_unknown'|'callback_failed';
  slot?:string;event_id?:string;attempt?:number;body_bytes?:number;response_bytes?:number;retry:false;
};
export class ReviewerEventError extends Error {
  constructor(readonly code:'configuration_invalid'|'invalid_request'|'unauthorized'|'callback_failed'|'store_unavailable'|'limit'|'conflict'|'unknown'){
    super('Reviewer event '+code);this.name='ReviewerEventError';
  }
}
const DAY=86400000,MIN_TTL=60000,SLOT_WINDOW=300000,STORE_TIMEOUT=5000,DRAIN_TIMEOUT=55000;
type BoundedWork=<T>(work:()=>Promise<T>,code:ReviewerEventError['code'],settlementOnly?:boolean)=>Promise<T>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const methodNames=['beginVerification','commitSubscription','readSubscription','removeSubscription','reserveDelivery','confirmDelivery','completeDelivery'] as const;
const fail=(code:ReviewerEventError['code']):never=>{throw new ReviewerEventError(code);};
function record(value:unknown):value is Record<string,unknown>{
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&
    Reflect.ownKeys(value).every(key=>typeof key==='string'&&'value' in Object.getOwnPropertyDescriptor(value,key)!);
}
function keys(value:Record<string,unknown>,required:string[],optional:string[]=[]):boolean{
  return required.every(key=>Object.hasOwn(value,key))&&Object.keys(value).every(key=>[...required,...optional].includes(key));
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameIdentity=(a:McpOAuthPrincipal,b:McpOAuthPrincipal)=>a.subject===b.subject&&a.clientId===b.clientId&&a.audience===b.audience;
const sameSource=(a:ReviewerEventSource,b:ReviewerEventSource)=>a.commit===b.commit&&a.runtimeManifestSha256===b.runtimeManifestSha256&&a.bootstrapSha256===b.bootstrapSha256;
function validIdentity(value:unknown):value is McpOAuthPrincipal{
  if(!record(value)||!keys(value,['subject','clientId','audience'])||typeof value.subject!=='string'||!UUID.test(value.subject)||
    typeof value.clientId!=='string'||!UUID.test(value.clientId)||typeof value.audience!=='string')return false;
  try{const url=new URL(value.audience);return url.protocol==='https:'&&!url.username&&!url.password&&!url.hash&&!url.search&&!url.port&&url.href===value.audience;}
  catch{return false;}
}
function validSource(value:unknown):value is ReviewerEventSource{
  return record(value)&&keys(value,['commit','runtimeManifestSha256','bootstrapSha256'])&&
    typeof value.commit==='string'&&/^[0-9a-f]{40}$/.test(value.commit)&&
    typeof value.runtimeManifestSha256==='string'&&/^[0-9a-f]{64}$/.test(value.runtimeManifestSha256)&&
    typeof value.bootstrapSha256==='string'&&/^[0-9a-f]{64}$/.test(value.bootstrapSha256);
}
function validSession(value:unknown,identity:McpOAuthPrincipal):value is McpOAuthSession{
  if(!record(value)||!keys(value,['subject','clientId','audience','sessionId','issuedAt','expiresAt'])||
    !sameIdentity(value as unknown as McpOAuthPrincipal,identity)||typeof value.sessionId!=='string'||!UUID.test(value.sessionId))return false;
  return Number.isSafeInteger(value.issuedAt)&&Number.isSafeInteger(value.expiresAt)&&
    (value.issuedAt as number)>0&&(value.expiresAt as number)>(value.issuedAt as number)&&
    (value.expiresAt as number)-(value.issuedAt as number)<=3600;
}
function normalizedCallback(value:unknown):string{
  if(typeof value!=='string'||value.length>2048||/[\x00-\x20\x7f]/.test(value)||value.includes('#'))return fail('invalid_request');
  try{const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||/^https:\/\/[^/?#]*@/i.test(value))return fail('invalid_request');return url.href;}
  catch{return fail('invalid_request');}
}
function validSecret(value:unknown):value is string{
  if(typeof value!=='string'||value.length>94||!value.startsWith('whsec_'))return false;
  const decoded=Buffer.from(value.slice(6),'base64');return decoded.length>=24&&decoded.length<=64&&decoded.toString('base64')===value.slice(6);
}
function slotAt(role:ReviewerEventRole,now:number):number|null{
  const width=role==='batch'?1800000:3600000,slot=Math.floor(now/width)*width;
  if(now-slot>=SLOT_WINDOW)return null;
  if(role==='scheduled'&&![9,12,15,18,20,21,22,23].includes((new Date(slot).getUTCHours()+9)%24))return null;
  return slot;
}
/** Pure construction, no store/authorization/webhook call and no timer/route.
 * A real durable encrypted adapter and authoritative issuer-catalog authorization
 * are mandatory activation dependencies. Private session metadata is not a JWT.
 */
export function createReviewerEventCoordinator(configuration:ReviewerEventCoordinatorOptions){
  if(!record(configuration)||!keys(configuration,['role','identity','source','store','authorize'],['now'])||
    !['batch','scheduled'].includes(configuration.role)||!validIdentity(configuration.identity)||!validSource(configuration.source)||
    !configuration.store||configuration.store.persistence!=='durable'||configuration.store.encryptedCredentials!==true||
    methodNames.some(method=>typeof configuration.store[method]!=='function')||typeof configuration.authorize!=='function'||
    configuration.now!==undefined&&typeof configuration.now!=='function')return fail('configuration_invalid');
  const role=configuration.role,identity=Object.freeze({...configuration.identity}),source=Object.freeze({...configuration.source});
  const store=configuration.store,authorize=configuration.authorize,now=configuration.now??Date.now;
  let closed=false;
  const pending=new Set<Promise<unknown>>(),admissions=new Set<{settled:boolean;pending:Set<Promise<unknown>>}>();
  const ensureOpen=()=>{if(closed)return fail('store_unavailable');};
  function admitted<T>(work:(bounded:BoundedWork)=>Promise<T>):Promise<T>{
    if(closed||admissions.size>=2)return Promise.reject(new ReviewerEventError('store_unavailable'));
    const admission={settled:false,pending:new Set<Promise<unknown>>()};admissions.add(admission);
    const release=()=>{if(admission.settled&&!admission.pending.size)admissions.delete(admission);};
    const bounded:BoundedWork=async<T>(dependency:()=>Promise<T>,code:ReviewerEventError['code'],settlementOnly=false):Promise<T>=>{
      if(!settlementOnly)ensureOpen();
      // A response deadline does not settle the dependency or free its admission.
      // Keep rejected dependencies observed until their actual settlement too.
      const actual=Promise.resolve().then(()=>{if(!settlementOnly)ensureOpen();return dependency();});
      pending.add(actual);admission.pending.add(actual);
      const settled=()=>{pending.delete(actual);admission.pending.delete(actual);release();};
      void actual.then(settled,settled);
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{return await Promise.race([actual,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new ReviewerEventError(code)),STORE_TIMEOUT);})]);}
      catch{return fail(code);}finally{if(timer)clearTimeout(timer);}
    };
    // The whole task also owns direct callback work and any later accounting.
    const actual=Promise.resolve().then(()=>{ensureOpen();return work(bounded);});pending.add(actual);
    const settled=()=>{pending.delete(actual);admission.settled=true;release();};
    void actual.then(settled,settled);return actual;
  }
  async function drain(){while(pending.size)await Promise.allSettled([...pending]);}
  const name=role==='batch'?'review.pickup_slot':'review.sweep_slot';
  const clock=()=>{const time=now();if(!Number.isSafeInteger(time)||time<=0)return fail('store_unavailable');return time;};
  const subscriptionId=(callback:string)=>'review_sub_'+digest([identity.subject,identity.clientId,identity.audience,role,name,callback,'{}']);
  function freshPrincipal(principal:McpOAuthSession):McpOAuthSession{
    const time=clock()/1000;if(!validSession(principal,identity)||principal.expiresAt<=time||principal.issuedAt>time+30)return fail('unauthorized');
    return Object.freeze({...principal});
  }
  async function authorization(principal:McpOAuthSession,bounded:BoundedWork):Promise<string>{
    const result=await bounded(()=>authorize(principal),'unauthorized');
    if(!record(result)||!keys(result,['active'],['revision'])||result.active!==true||typeof result.revision!=='string'||!ID.test(result.revision))return fail('unauthorized');
    return result.revision;
  }
  function parse(input:unknown,subscribing:boolean){
    if(!record(input)||!keys(input,['name','arguments','delivery'],subscribing?['cursor','ttlMs']:[])||input.name!==name||
      !record(input.arguments)||Object.keys(input.arguments).length||!record(input.delivery)||
      !keys(input.delivery,subscribing?['mode','url','secret']:['mode','url'])||input.delivery.mode!=='webhook')return fail('invalid_request');
    if(subscribing&&(!Object.hasOwn(input,'cursor')||input.cursor!==null||!validSecret(input.delivery.secret)))return fail('invalid_request');
    const ttlMs=input.ttlMs===undefined||input.ttlMs===null?DAY:input.ttlMs;
    if(subscribing&&(!Number.isSafeInteger(ttlMs)||(ttlMs as number)<MIN_TTL||(ttlMs as number)>DAY))return fail('invalid_request');
    return {callback:normalizedCallback(input.delivery.url),secret:input.delivery.secret as string|undefined,ttlMs:ttlMs as number};
  }
  function validSubscription(value:unknown,time:number):value is ReviewEventSubscription{
    if(!record(value)||!keys(value,['role','id','identity','session','source','authorizationRevision','callback','secret','version','issuedAt','expiresAt'])||
      value.role!==role||!validIdentity(value.identity)||!sameIdentity(value.identity,identity)||!validSession(value.session,identity)||
      !validSource(value.source)||!sameSource(value.source,source)||typeof value.authorizationRevision!=='string'||!ID.test(value.authorizationRevision)||
      !validSecret(value.secret)||!Number.isSafeInteger(value.version)||(value.version as number)<1||
      !Number.isSafeInteger(value.issuedAt)||!Number.isSafeInteger(value.expiresAt))return false;
    try{return normalizedCallback(value.callback)===value.callback&&value.id===subscriptionId(value.callback as string)&&
      (value.issuedAt as number)<=time+30000&&(value.expiresAt as number)>time&&
      (value.expiresAt as number)-(value.issuedAt as number)>=MIN_TTL&&(value.expiresAt as number)-(value.issuedAt as number)<=DAY;}
    catch{return false;}
  }
  return Object.freeze({
    async listEvents(principal:McpOAuthSession){
      return admitted(async bounded=>{
      await authorization(freshPrincipal(principal),bounded);
      return {events:[{name,description:role==='batch'?'A fixed UTC half-hour pickup slot,48 per day. No replay or arbitrary cadence.':'A fixed JST sweep slot at09,12,15,18,20,21,22,23. No replay or arbitrary cadence.',
        delivery:['webhook'],inputSchema:{type:'object',properties:{},additionalProperties:false},payloadSchema:{type:'object',
          properties:{role:{const:role},slot:{type:'string',format:'date-time'},source_commit:{type:'string',pattern:'^[0-9a-f]{40}$'},runtime_manifest_sha256:{type:'string',pattern:'^[0-9a-f]{64}$'},bootstrap_sha256:{type:'string',pattern:'^[0-9a-f]{64}$'}},
          required:['role','slot','source_commit','runtime_manifest_sha256','bootstrap_sha256'],additionalProperties:false}}],nextCursor:null};
      });
    },
    async subscribe(principal:McpOAuthSession,input:unknown){
      return admitted(async bounded=>{
      const parsed=parse(input,true),session=freshPrincipal(principal),revision=await authorization(session,bounded),id=subscriptionId(parsed.callback);
      const candidate:VerificationReservationInput={role,id,identity,session,source,authorizationRevision:revision,callback:parsed.callback,
        secretDigest:createHash('sha256').update(parsed.secret!).digest('hex'),ttlMs:parsed.ttlMs,now:clock()};
      const reserved=await bounded(()=>store.beginVerification(candidate),'store_unavailable');
      if(reserved.status!=='reserved')return fail(reserved.status==='denied'&&reserved.reason==='limit'?'limit':'conflict');
      if(!ID.test(reserved.reservationId)||!Number.isSafeInteger(reserved.reservedAt)||Math.abs(reserved.reservedAt-clock())>30000||
        reserved.expectedVersion!==null&&(!Number.isSafeInteger(reserved.expectedVersion)||reserved.expectedVersion<1))return fail('store_unavailable');
      ensureOpen();const verified=await verifyReviewCallback(parsed.callback,parsed.secret!,id);
      if(verified.status!=='verified')return fail('callback_failed');
      if(await authorization(session,bounded)!==revision)return fail('unauthorized');
      const current=clock();if(current-reserved.reservedAt>=30000||session.expiresAt<=current/1000)return fail('unauthorized');
      const expiresAt=reserved.reservedAt+parsed.ttlMs;
      const committed=await bounded(()=>store.commitSubscription({...candidate,reservationId:reserved.reservationId,expectedVersion:reserved.expectedVersion,
        secret:parsed.secret!,expiresAt,now:current}),'unknown');
      if(committed.status!=='committed'||!validSubscription(committed.subscription,clock())||committed.subscription.id!==id||
        committed.subscription.expiresAt!==expiresAt||committed.subscription.authorizationRevision!==revision||
        digest(committed.subscription.session)!==digest(session)||committed.subscription.secret!==parsed.secret)return fail('unknown');
      return {id,refreshBefore:new Date(expiresAt).toISOString(),cursor:null,truncated:false as const};
      });
    },
    async unsubscribe(principal:McpOAuthSession,input:unknown){
      return admitted(async bounded=>{
      const parsed=parse(input,false);await authorization(freshPrincipal(principal),bounded);
      const removed=await bounded(()=>store.removeSubscription({role,id:subscriptionId(parsed.callback),identity,now:clock()}),'unknown');
      if(removed!==true)return fail('conflict');return {} as Record<string,never>;
      });
    },
    async deliverCurrentSlot():Promise<ReviewerEventDeliveryReceipt>{
      return admitted(async bounded=>{
      let slot:string|undefined,eventId:string|undefined,attempt:number|undefined,reservationId:string|undefined,version:number|undefined;
      const result=(status:ReviewerEventDeliveryReceipt['status'],reason?:ReviewerEventDeliveryReceipt['reason'],response?:ReviewWebhookReceipt):ReviewerEventDeliveryReceipt=>
        ({status,...(reason?{reason}:{}),...(slot?{slot}:{}),...(eventId?{event_id:eventId}:{}),...(attempt?{attempt}:{}),
          ...(response?{body_bytes:response.body_bytes,response_bytes:response.response_bytes}:{}),retry:false});
      async function complete(outcome:DeliveryCompletionInput['outcome'],response?:ReviewWebhookReceipt):Promise<boolean>{
        if(!reservationId||!slot||!eventId||!version)return false;
        const completion={role,reservationId,slot,eventId,version,now:clock(),outcome,...(response?{receipt:response}:{})};
        return await bounded(()=>store.completeDelivery(completion),'unknown',true)===true;
      }
      try{
        const initial=clock(),slotTime=slotAt(role,initial);if(slotTime===null)return result('not_due');
        slot=new Date(slotTime).toISOString();
        const subscription=await bounded(()=>store.readSubscription(role),'store_unavailable');
        if(subscription===null)return result('unsubscribed');if(!validSubscription(subscription,clock()))return result('blocked','invalid_subscription');
        const bound={...subscription,identity:{...subscription.identity},session:{...subscription.session},source:{...subscription.source}};
        if(await authorization(bound.session,bounded)!==bound.authorizationRevision)return result('blocked','unauthorized');
        eventId='review_evt_'+digest([bound.id,role,slot]);
        const event:ReviewWebhookEvent={eventId,name,timestamp:slot,data:{role,slot,source_commit:source.commit,runtime_manifest_sha256:source.runtimeManifestSha256,bootstrap_sha256:source.bootstrapSha256},cursor:null};
        if(slotAt(role,clock())!==slotTime||bound.expiresAt<=clock())return result('blocked','invalid_subscription');
        const candidate:DeliveryReservationInput={role,id:bound.id,identity,session:bound.session,source,authorizationRevision:bound.authorizationRevision,version:bound.version,slot,event,now:clock()};
        const reserved=await bounded(()=>store.reserveDelivery(candidate),'store_unavailable');
        if(reserved.status!=='reserved')return result('blocked','reservation_denied');
        if(!ID.test(reserved.reservationId)||!Number.isSafeInteger(reserved.attempt)||reserved.attempt<1||reserved.attempt>3||JSON.stringify(reserved.event)!==JSON.stringify(event))return result('unknown','store_unavailable');
        reservationId=reserved.reservationId;attempt=reserved.attempt;version=bound.version;
        if(await authorization(bound.session,bounded)!==bound.authorizationRevision||slotAt(role,clock())!==slotTime||bound.expiresAt<=clock()){
          return await complete('blocked')?result('blocked','unauthorized'):result('unknown','completion_unknown');
        }
        const confirmation={...candidate,reservationId:reserved.reservationId,now:clock()};
        const confirmed=await bounded(()=>store.confirmDelivery(confirmation),'unknown');
        if(confirmed!==true)return await complete('blocked')?result('blocked','reservation_denied'):result('unknown','completion_unknown');
        if(slotAt(role,clock())!==slotTime||bound.expiresAt<=clock())return await complete('blocked')?result('blocked','invalid_subscription'):result('unknown','completion_unknown');
        ensureOpen();const response=await sendReviewWebhook(bound.callback,bound.secret,bound.id,event);
        const outcome:DeliveryCompletionInput['outcome']=response.status==='accepted'?'accepted':
          response.attempted&&(['timeout','transport_failed','response_limit'].includes(response.reason??'')||
            (response.http_status??0)>=200&&(response.http_status??0)<300)?'unknown':
          !response.attempted&&['timeout','dns_failed'].includes(response.reason??'')||
          response.reason==='http_rejected'&&[429,500,502,503,504].includes(response.http_status??0)?'retryable':'rejected';
        if(!await complete(outcome,response))return result('unknown','completion_unknown',response);
        return result(outcome==='accepted'?'accepted':outcome==='unknown'?'unknown':'rejected',outcome==='accepted'?undefined:'callback_failed',response);
      }catch(error){
        if(reservationId){try{await complete(error instanceof ReviewerEventError&&error.code==='unauthorized'?'blocked':'unknown');}catch{/* Unknown completion remains non-replayable in the store. */}
          return result(error instanceof ReviewerEventError&&error.code==='unauthorized'?'blocked':'unknown',error instanceof ReviewerEventError&&error.code==='unauthorized'?'unauthorized':'store_unavailable');}
        return result('blocked',error instanceof ReviewerEventError&&error.code==='unauthorized'?'unauthorized':'store_unavailable');
      }
      });
    },
    async close():Promise<void>{
      closed=true;let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([drain(),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Reviewer event coordinator drain incomplete')),DRAIN_TIMEOUT);})]);}
      finally{if(timer)clearTimeout(timer);}
    },
  });
}
