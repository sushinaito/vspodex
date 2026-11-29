import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import type {PostgresReviewerPrivateStore} from './postgres-store';
import type {McpOAuthSession} from './mcp-oauth';
import type {PersistentReviewerEventStore,ReviewerEventRole,ReviewEventSubscription,VerificationReservationInput,VerifiedSubscriptionInput,OwnedUnsubscribeInput,DeliveryReservationInput,DeliveryCompletionInput,ReviewerEventAuthorization} from './mcp-reviewer-events';

export interface ReviewerControlReservationInput {role:ReviewerEventRole;kind:'metadata'|'event';maximumResponseBytes:32768;}
export interface ReviewerControlCompletionInput {role:ReviewerEventRole;reservationId:string;responseBytes:number;}
export interface PostgresReviewerEventOptions {role:ReviewerEventRole;store:PostgresReviewerPrivateStore;keyId:string;encryptionKey:Uint8Array;}
export interface PostgresReviewerEventStore extends PersistentReviewerEventStore {
  reserveControl(input:ReviewerControlReservationInput):Promise<string|undefined>;
  completeControl(input:ReviewerControlCompletionInput):Promise<boolean>;
  authorize(session:McpOAuthSession):Promise<ReviewerEventAuthorization>;
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64=/^[0-9a-f]{64}$/;
const invalid=():never=>{throw new Error('Event persistence unavailable');};
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&Reflect.ownKeys(value).every(k=>typeof k==='string'&&'value' in Object.getOwnPropertyDescriptor(value,k)!);
const exact=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const integer=(n:unknown,min:number,max=Number.MAX_SAFE_INTEGER):n is number=>Number.isSafeInteger(n)&&(n as number)>=min&&(n as number)<=max;
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
function binding(value:unknown,role:ReviewerEventRole):value is ReviewEventSubscription{
  if(!object(value)||value.role!==role||typeof value.id!=='string'||!/^review_sub_[0-9a-f]{64}$/.test(value.id)||
    !object(value.identity)||!exact(value.identity,['subject','clientId','audience'])||!object(value.session)||
    !exact(value.session,['subject','clientId','audience','sessionId','issuedAt','expiresAt'])||!object(value.source)||
    !exact(value.source,['commit','runtimeManifestSha256','bootstrapSha256']))return false;
  const {identity,session,source}=value;
  if(typeof identity.subject!=='string'||!UUID.test(identity.subject)||typeof identity.clientId!=='string'||!UUID.test(identity.clientId)||typeof identity.audience!=='string'||
    session.subject!==identity.subject||session.clientId!==identity.clientId||session.audience!==identity.audience||typeof session.sessionId!=='string'||!UUID.test(session.sessionId)||
    !integer(session.issuedAt,1)||!integer(session.expiresAt,session.issuedAt+1,session.issuedAt+3600)||
    typeof source.commit!=='string'||!/^[0-9a-f]{40}$/.test(source.commit)||typeof source.runtimeManifestSha256!=='string'||!HEX64.test(source.runtimeManifestSha256)||
    typeof source.bootstrapSha256!=='string'||!HEX64.test(source.bootstrapSha256)||typeof value.authorizationRevision!=='string'||!/^[0-9a-f]{32}$/.test(value.authorizationRevision))return false;
  try{const url=new URL(identity.audience);return url.protocol==='https:'&&!url.username&&!url.password&&!url.hash&&!url.search&&!url.port&&url.href===identity.audience;}catch{return false;}
}
function privateCredentials(callback:unknown,secret:unknown):{callback:string;secret:string}{
  if(typeof callback!=='string'||callback.length>2048||/[\x00-\x20\x7f]/.test(callback)||typeof secret!=='string'||secret.length>94||!secret.startsWith('whsec_'))return invalid();
  const bytes=Buffer.from(secret.slice(6),'base64');if(bytes.length<24||bytes.length>64||bytes.toString('base64')!==secret.slice(6))return invalid();
  try{const url=new URL(callback);if(url.protocol!=='https:'||url.username||url.password||url.hash||url.href!==callback)return invalid();}catch{return invalid();}
  return {callback,secret};
}
const aad=(record:ReviewEventSubscription)=>Buffer.from('tsukimi-review-mcp-credentials/v1\0'+JSON.stringify({role:record.role,id:record.id,identity:{subject:record.identity.subject,clientId:record.identity.clientId,audience:record.identity.audience},session:{subject:record.session.subject,clientId:record.session.clientId,audience:record.session.audience,sessionId:record.session.sessionId,issuedAt:record.session.issuedAt,expiresAt:record.session.expiresAt},source:{commit:record.source.commit,runtimeManifestSha256:record.source.runtimeManifestSha256,bootstrapSha256:record.source.bootstrapSha256},authorizationRevision:record.authorizationRevision}));
/** Import/construction are inert. Trusted composition supplies only the existing
 * restricted role-proven pool seam and a private AES key; no env/pool fallback. */
export function createPostgresReviewerEventStore(options:PostgresReviewerEventOptions):PostgresReviewerEventStore{
  if(!object(options)||!exact(options,['role','store','keyId','encryptionKey'])||!['batch','scheduled'].includes(options.role)||
    !options.store||typeof options.store.controlTransaction!=='function'||typeof options.keyId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(options.keyId)||
    !(options.encryptionKey instanceof Uint8Array)||options.encryptionKey.byteLength!==32||!options.encryptionKey.some(n=>n!==0))return invalid();
  const role=options.role,store=options.store,keyId=options.keyId,key=Buffer.from(options.encryptionKey);
  function requireRole(value:unknown){if(value!==role)return invalid();}
  function requireBinding(value:unknown){if(!binding(value,role))return invalid();}
  async function call(operation:string,payload:unknown):Promise<unknown>{
    const wire=JSON.stringify(payload);if(Buffer.byteLength(wire)>12288)return invalid();
    try{return await store.controlTransaction(async q=>{const rows=await q('SELECT review_mcp_events.call($1::text,$2::text::jsonb) AS value',[operation,wire]);if(rows.length!==1||!Object.hasOwn(rows[0]!,'value'))return invalid();const value=rows[0]!.value;if(Buffer.byteLength(JSON.stringify(value))>12288)return invalid();return value;});}catch{return invalid();}
  }
  function encrypt(value:VerifiedSubscriptionInput){
    const credentials=privateCredentials(value.callback,value.secret),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(aad(value as unknown as ReviewEventSubscription));const ciphertext=Buffer.concat([cipher.update(JSON.stringify(credentials),'utf8'),cipher.final()]);
    return {key_id:keyId,ciphertext:ciphertext.toString('base64'),nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64')};
  }
  function decode(value:unknown):ReviewEventSubscription{
    if(!object(value)||!exact(value,['role','id','identity','session','source','authorizationRevision','version','issuedAt','expiresAt','credentials'])||!binding(value,role)||
      !integer(value.version,1)||!integer(value.issuedAt,1)||!integer(value.expiresAt,value.issuedAt+60000,value.issuedAt+86400000)||!object(value.credentials)||
      !exact(value.credentials,['key_id','ciphertext','nonce','tag'])||value.credentials.key_id!==keyId)return invalid();
    try{
      const fields=value.credentials;for(const field of ['ciphertext','nonce','tag'])if(typeof fields[field]!=='string'||Buffer.from(fields[field] as string,'base64').toString('base64')!==fields[field])return invalid();
      const nonce=Buffer.from(fields.nonce as string,'base64'),tag=Buffer.from(fields.tag as string,'base64'),ciphertext=Buffer.from(fields.ciphertext as string,'base64');if(nonce.length!==12||tag.length!==16||ciphertext.length<1||ciphertext.length>4096)return invalid();
      const decipher=createDecipheriv('aes-256-gcm',key,nonce);decipher.setAAD(aad(value as unknown as ReviewEventSubscription));decipher.setAuthTag(tag);
      const decrypted=JSON.parse(Buffer.concat([decipher.update(ciphertext),decipher.final()]).toString('utf8')) as unknown;if(!object(decrypted)||!exact(decrypted,['callback','secret']))return invalid();
      const credentials=privateCredentials(decrypted.callback,decrypted.secret),{credentials:_encrypted,...record}=value;return {...record,...credentials} as unknown as ReviewEventSubscription;
    }catch{return invalid();}
  }
  function candidate(input:VerificationReservationInput){
    requireBinding(input);if(!integer(input.now,1)||!integer(input.ttlMs,60000,86400000)||typeof input.secretDigest!=='string'||!HEX64.test(input.secretDigest))return invalid();
    if(typeof input.callback!=='string'||input.callback.length>2048)return invalid();
    return {role,id:input.id,identity:input.identity,session:input.session,source:input.source,authorizationRevision:input.authorizationRevision,callbackHash:hash(input.callback),secretDigest:input.secretDigest,ttlMs:input.ttlMs};
  }
  function delivery(input:DeliveryReservationInput){
    requireBinding(input);if(!integer(input.version,1)||!integer(input.now,1)||typeof input.slot!=='string'||new Date(input.slot).toISOString()!==input.slot)return invalid();
    const eventWire=JSON.stringify(input.event);if(Buffer.byteLength(eventWire)>1024||!object(input.event)||input.event.timestamp!==input.slot||input.event.cursor!==null)return invalid();
    return {role,id:input.id,identity:input.identity,session:input.session,source:input.source,authorizationRevision:input.authorizationRevision,version:input.version,slot:input.slot,eventWire};
  }
  const adapter:PostgresReviewerEventStore={
    persistence:'durable' as const,encryptedCredentials:true as const,
    async beginVerification(input){const data=candidate(input),value=await call('begin_verification',{...data,reservationId:randomUUID()});if(!object(value))return invalid();if(value.status==='denied'&&['limit','conflict'].includes(String(value.reason)))return {status:'denied' as const,reason:value.reason as 'limit'|'conflict'};if(!exact(value,['status','reservationId','reservedAt','expectedVersion'])||value.status!=='reserved'||typeof value.reservationId!=='string'||!UUID.test(value.reservationId)||!integer(value.reservedAt,1)||value.expectedVersion!==null&&!integer(value.expectedVersion,1))return invalid();return value as unknown as {status:'reserved';reservationId:string;reservedAt:number;expectedVersion:number|null};},
    async commitSubscription(input){const data=candidate(input);if(!UUID.test(input.reservationId)||input.expectedVersion!==null&&!integer(input.expectedVersion,1)||!integer(input.expiresAt,1)||hash(input.secret)!==input.secretDigest)return invalid();const value=await call('commit_subscription',{...data,reservationId:input.reservationId,expectedVersion:input.expectedVersion,expiresAt:input.expiresAt,credentials:encrypt(input)});if(!object(value))return invalid();if(value.status==='denied')return {status:'denied' as const};if(!exact(value,['status','subscription'])||value.status!=='committed')return invalid();return {status:'committed' as const,subscription:decode(value.subscription)};},
    async readSubscription(inputRole){requireRole(inputRole);const value=await call('read_subscription',{role});return value===null?null:decode(value);},
    async removeSubscription(input:OwnedUnsubscribeInput){requireRole(input.role);if(!/^review_sub_[0-9a-f]{64}$/.test(input.id)||!object(input.identity))return invalid();const value=await call('remove_subscription',{role,id:input.id,identity:input.identity});if(typeof value!=='boolean')return invalid();return value;},
    async reserveDelivery(input){const data=delivery(input),value=await call('reserve_delivery',{...data,reservationId:randomUUID()});if(!object(value))return invalid();if(value.status==='denied')return {status:'denied' as const};if(!exact(value,['status','reservationId','attempt','eventWire'])||value.status!=='reserved'||typeof value.reservationId!=='string'||!UUID.test(value.reservationId)||!integer(value.attempt,1,3)||value.eventWire!==data.eventWire)return invalid();return {status:'reserved' as const,reservationId:value.reservationId,attempt:value.attempt,event:JSON.parse(value.eventWire as string) as DeliveryReservationInput['event']};},
    async confirmDelivery(input){const data=delivery(input);if(!UUID.test(input.reservationId))return invalid();const value=await call('confirm_delivery',{...data,reservationId:input.reservationId});if(typeof value!=='boolean')return invalid();return value;},
    async completeDelivery(input:DeliveryCompletionInput){requireRole(input.role);if(!UUID.test(input.reservationId)||!integer(input.version,1)||typeof input.slot!=='string'||!/^review_evt_[0-9a-f]{64}$/.test(input.eventId)||!['accepted','retryable','rejected','unknown','blocked'].includes(input.outcome))return invalid();const receipt=input.receipt?{status:input.receipt.status,attempted:input.receipt.attempted,body_bytes:input.receipt.body_bytes,response_bytes:input.receipt.response_bytes,...(input.receipt.reason?{reason:input.receipt.reason}:{}),...(input.receipt.http_status?{http_status:input.receipt.http_status}:{})}:null;const value=await call('complete_delivery',{role,reservationId:input.reservationId,slot:input.slot,eventId:input.eventId,version:input.version,outcome:input.outcome,receipt});if(typeof value!=='boolean')return invalid();return value;},
    async reserveControl(input){requireRole(input.role);if(!['metadata','event'].includes(input.kind)||input.maximumResponseBytes!==32768)return invalid();const value=await call('control_reserve',{role,kind:input.kind,maximumResponseBytes:32768,reservationId:randomUUID()});if(value===null)return undefined;if(!object(value)||!exact(value,['reservationId'])||typeof value.reservationId!=='string'||!UUID.test(value.reservationId))return invalid();return value.reservationId;},
    async completeControl(input){requireRole(input.role);if(!UUID.test(input.reservationId)||!integer(input.responseBytes,0,32768))return invalid();const value=await call('control_complete',{role,reservationId:input.reservationId,responseBytes:input.responseBytes});if(typeof value!=='boolean')return invalid();return value;},
    async authorize(session){const identity={subject:session.subject,clientId:session.clientId,audience:session.audience};if(!UUID.test(session.subject)||!UUID.test(session.clientId)||!UUID.test(session.sessionId)||!integer(session.issuedAt,1)||!integer(session.expiresAt,session.issuedAt+1,session.issuedAt+3600)||typeof session.audience!=='string'||session.audience.length>2048)return invalid();const value=await call('authorize',{role,identity,session});if(!object(value))return invalid();if(exact(value,['active'])&&value.active===false)return {active:false};if(exact(value,['active','revision'])&&value.active===true&&typeof value.revision==='string'&&/^[0-9a-f]{32}$/.test(value.revision))return {active:true,revision:value.revision};return invalid();}
  };
  return Object.freeze(adapter);
}
