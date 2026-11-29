import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from '@tsukimi/db/d1';
import {log} from '../log';

/**
 * Daily Auth identity reconciliation (owner decision 2026-10-01): compare the
 * active D1 identities with the Supabase Auth users and REPORT; never delete.
 *
 * - An active D1 identity whose Auth user is gone (or soft-deleted) needs the
 *   operator's D1-first deletion runbook (docs/runbook-account-deletion.md).
 * - A signed-in Auth user with no active D1 identity is informational; one that
 *   carries a D1 barrier is a deletion whose Supabase step is still pending.
 * - A deletion sealed but not yet drained (an account above the single-batch
 *   bound) needs the operator to rerun the exact command. Its parking identity
 *   is internal and is never reported as an account whose Auth user is gone.
 *
 * Bounds: at most 10 Admin API pages of 1,000 users, GET only, five seconds per
 * request, no retry within a run; one read-only D1 batch before the listing and
 * one read-only recheck of any flagged identity after it. Scheduled once per UTC
 * day by the durable daily-job slot, native backend only.
 */
export const AUTH_RECONCILE_LIMITS=Object.freeze({pages:10,perPage:1000,timeoutMs:5000,pageBytes:16*1024*1024,identities:10000,reported:50});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AuthAdminConfig {origin:string;key:string;fetch?:typeof fetch}
/** Optional: both variables or neither. Never echoes either value. Only an
 * https Supabase project origin is accepted, so the key cannot be sent elsewhere. */
export function parseAuthAdminConfig(env:NodeJS.ProcessEnv):AuthAdminConfig|undefined {
 const url=env.SUPABASE_URL||undefined,key=env.SUPABASE_AUTH_ADMIN_KEY||undefined;
 if(url===undefined&&key===undefined)return undefined;
 let origin='';
 try{
  const u=new URL(url??'invalid:');
  if(u.protocol!=='https:'||!/^[a-z0-9]{20}\.supabase\.co$/.test(u.hostname)||u.port||u.username||u.password||u.search||u.hash||(u.pathname!=='/'&&u.pathname!==''))throw Error();
  if(!key||key.length<32||key.length>4096||/[\s\0]/.test(key))throw Error();
  origin=u.origin;
 }catch{throw Error('Invalid Supabase Auth Admin configuration: SUPABASE_URL must be the https://<project>.supabase.co origin and SUPABASE_AUTH_ADMIN_KEY a server secret key');}
 return Object.freeze({origin,key:key!});
}

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
function readOnly(value:unknown,count:number):Record<string,unknown>[][] {
 if(!Array.isArray(value)||value.length!==count)throw Error('Unknown Auth reconciliation receipt');
 return value.map(r=>{
  if(r?.success!==true||!Array.isArray(r.results)||!Number.isSafeInteger(r.meta?.rows_read)||r.meta?.rows_written!==0)throw Error('Unknown Auth reconciliation receipt');
  return r.results as Record<string,unknown>[];
 });
}
const ids=(rows:Record<string,unknown>[],label:string)=>{
 if(rows.length>AUTH_RECONCILE_LIMITS.identities)throw Error(`More than ${AUTH_RECONCILE_LIMITS.identities} ${label}; the reconciliation bound is exceeded`);
 return rows.map(r=>{if(typeof r.id!=='string'||!UUID.test(r.id))throw Error('Unknown Auth reconciliation receipt');return r.id;});
};

/** Read-only D1 side: three index-only reads, and a recheck of flagged identities. */
export function createD1AuthReconcileStore(binding:Binding) {
 if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw Error('Native Auth reconciliation binding required');
 const limit=AUTH_RECONCILE_LIMITS.identities+1;
 return {
  async snapshot(signal?:AbortSignal){
   const r=readOnly(await withD1YouTubeCommit(5000,()=>binding.batch([
    binding.prepare(`SELECT a.id FROM app_auth_identity a WHERE NOT EXISTS(SELECT 1 FROM app_auth_identity_drain d WHERE d.drain_id=a.id) ORDER BY a.id LIMIT ${limit}`),
    binding.prepare(`SELECT auth_id AS id FROM app_auth_identity_tombstone ORDER BY auth_id LIMIT ${limit}`),
    binding.prepare(`SELECT auth_id AS id FROM app_auth_identity_drain ORDER BY auth_id LIMIT ${limit}`),
   ]),signal),3);
   return {active:ids(r[0]!,'active D1 identities'),barriers:ids(r[1]!,'D1 deletion barriers'),draining:ids(r[2]!,'D1 deletions still draining')};
  },
  async stillActive(candidates:string[],signal?:AbortSignal){
   if(!candidates.length)return [];
   const r=readOnly(await withD1YouTubeCommit(5000,()=>binding.batch([
    binding.prepare('SELECT j.value AS id FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM app_auth_identity a WHERE a.id=j.value) AND NOT EXISTS(SELECT 1 FROM app_auth_identity_drain d WHERE d.drain_id=j.value) ORDER BY j.value').bind(JSON.stringify(candidates)),
   ]),signal),1);
   return ids(r[0]!,'flagged identities');
  },
 };
}
export type D1AuthReconcileStore=ReturnType<typeof createD1AuthReconcileStore>;

interface AuthUser {id:string;signedIn:boolean;live:boolean}
async function bounded(response:Response,maximum:number):Promise<string>{
 const declared=response.headers.get('content-length');
 if(declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>maximum)){await response.body?.cancel().catch(()=>{});throw Error('Auth Admin page exceeds its byte bound');}
 if(!response.body)throw Error('Auth Admin page has no body');
 const reader=response.body.getReader(),chunks:Uint8Array[]=[];let total=0;
 try{for(;;){const next=await reader.read();if(next.done)break;total+=next.value.byteLength;if(total>maximum)throw Error('Auth Admin page exceeds its byte bound');chunks.push(next.value);}}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total));
}

/** One GET per page, never retried. Keeps only id, sign-in presence and deletion state. */
async function listAuthUsers(config:AuthAdminConfig,signal:AbortSignal){
 const request=config.fetch??((input:string|URL|Request,init?:RequestInit)=>globalThis.fetch(input,init));
 const headers:Record<string,string>={apikey:config.key,accept:'application/json',...(config.key.startsWith('sb_secret_')?{}:{authorization:'Bearer '+config.key})};
 const users=new Map<string,AuthUser>();let requests=0;
 for(let page=1;page<=AUTH_RECONCILE_LIMITS.pages;page++){
  signal.throwIfAborted();
  const url=`${config.origin}/auth/v1/admin/users?page=${page}&per_page=${AUTH_RECONCILE_LIMITS.perPage}`;
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(AUTH_RECONCILE_LIMITS.timeoutMs)]);
  requests++;let text:string,total:number|null;
  try{
   const response=await request(url,{method:'GET',headers,redirect:'error',signal:deadline});
   if(response.status!==200){await response.body?.cancel().catch(()=>{});throw Error('status '+response.status);}
   if(response.headers.get('content-type')?.split(';')[0]?.trim()!=='application/json'){await response.body?.cancel().catch(()=>{});throw Error('content type');}
   const count=response.headers.get('x-total-count');total=count!==null&&/^\d{1,9}$/.test(count)?Number(count):null;
   text=await bounded(response,AUTH_RECONCILE_LIMITS.pageBytes);
  }catch(cause){
   const reason=deadline.aborted&&!signal.aborted?`timed out after ${AUTH_RECONCILE_LIMITS.timeoutMs} ms`:cause instanceof Error?cause.message:'failed';
   throw new Error(`Supabase Auth Admin page ${page} ${reason}; no retry within this run`,{cause});
  }
  let body:unknown;try{body=JSON.parse(text);}catch{throw Error(`Supabase Auth Admin page ${page} is not JSON; no retry within this run`);}
  const list=(body as {users?:unknown})?.users;
  if(!Array.isArray(list)||list.length>AUTH_RECONCILE_LIMITS.perPage)throw Error(`Supabase Auth Admin page ${page} has an unexpected shape`);
  for(const u of list as Record<string,unknown>[]){
   if(!u||typeof u!=='object'||typeof u.id!=='string'||!UUID.test(u.id)||(u.last_sign_in_at!=null&&typeof u.last_sign_in_at!=='string')||(u.deleted_at!=null&&typeof u.deleted_at!=='string'))throw Error(`Supabase Auth Admin page ${page} has an unexpected user shape`);
   users.set(u.id,{id:u.id,signedIn:typeof u.last_sign_in_at==='string'&&u.last_sign_in_at.length>0,live:u.deleted_at==null});
  }
  if(list.length<AUTH_RECONCILE_LIMITS.perPage||(total!==null&&users.size>=total))return {users,pages:page,requests};
 }
 throw Error(`The Supabase Auth user listing exceeds ${AUTH_RECONCILE_LIMITS.pages} pages of ${AUTH_RECONCILE_LIMITS.perPage} (the 10,000-user bound); no comparison is attempted from a partial listing`);
}

export interface AuthReconcileReport {
 authUsers:number;activeIdentities:number;tombstones:number;pages:number;requests:number;
 needsAction:{count:number;authIds:string[]};
 signedInWithoutIdentity:{count:number;authIds:string[];pendingSupabaseDeletion:number};
 draining:{count:number;authIds:string[]};
}
const listed=(values:string[])=>values.slice(0,AUTH_RECONCILE_LIMITS.reported);

export function createAuthIdentityReconciliation(store:D1AuthReconcileStore,config?:AuthAdminConfig){
 return {
  async run(signal:AbortSignal):Promise<AuthReconcileReport>{
   if(!config)throw Error('Auth identity reconciliation is not configured: set SUPABASE_URL and SUPABASE_AUTH_ADMIN_KEY on the worker');
   // D1 first: an account the operator deletes D1-first during the listing is
   // rechecked below; a sign-up during the listing is merely informational.
   const d1=await store.snapshot(signal);
   const {users,pages,requests}=await listAuthUsers(config,signal);
   const active=new Set(d1.active),barriers=new Set(d1.barriers);
   const flagged=d1.active.filter(id=>!users.get(id)?.live);
   const gone=await store.stillActive(flagged,signal);
   const informational=[...users.values()].filter(u=>u.live&&u.signedIn&&!active.has(u.id)).map(u=>u.id).sort();
   const pending=informational.filter(id=>barriers.has(id)).length;
   const report:AuthReconcileReport={authUsers:users.size,activeIdentities:d1.active.length,tombstones:d1.barriers.length,pages,requests,
    needsAction:{count:gone.length,authIds:gone},signedInWithoutIdentity:{count:informational.length,authIds:informational,pendingSupabaseDeletion:pending},
    draining:{count:d1.draining.length,authIds:d1.draining}};
   if(gone.length)log.error('auth-identity-reconcile: active D1 identities have no Supabase Auth user; operator action: run the D1-first account deletion for each (never automatic)',undefined,{count:gone.length,authIds:listed(gone),truncated:gone.length>AUTH_RECONCILE_LIMITS.reported});
   if(d1.draining.length)log.error('auth-identity-reconcile: account deletions are sealed but still draining; operator action: rerun the exact auth-identity-delete command for each before deleting its Supabase Auth user (never automatic)',undefined,{count:d1.draining.length,authIds:listed(d1.draining),truncated:d1.draining.length>AUTH_RECONCILE_LIMITS.reported});
   if(informational.length)log.info('auth-identity-reconcile: signed-in Supabase Auth users have no active D1 identity (informational)',{count:informational.length,pendingSupabaseDeletion:pending,authIds:listed(informational),truncated:informational.length>AUTH_RECONCILE_LIMITS.reported});
   log.info('auth-identity-reconcile: finished',{authUsers:report.authUsers,activeIdentities:report.activeIdentities,tombstones:report.tombstones,needsAction:gone.length,draining:d1.draining.length,signedInWithoutIdentity:informational.length,pendingSupabaseDeletion:pending,pages,requests});
   return report;
  },
 };
}
export type AuthIdentityReconciliation=ReturnType<typeof createAuthIdentityReconciliation>;

/** The daily-job entry. Without a native reconciliation (PostgreSQL backend) it does nothing. */
export async function runAuthIdentityReconcile({signal,reconciliation}:{signal:AbortSignal;reconciliation?:AuthIdentityReconciliation}):Promise<AuthReconcileReport|{skipped:'postgres-backend'}>{
 if(!reconciliation)return {skipped:'postgres-backend'};
 return reconciliation.run(signal);
}
