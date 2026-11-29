/** Trusted operator/worker capability. Never construct from visitor supplied UUIDs.
 * Supabase verification remains in the existing callback/session boundary. */
import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from './youtube-admission';
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
export interface AuthSyncOptions {sourceId:string;namespace:string;generation:string;snapshotId:string;catalogHash:string}
export interface AuthDeletionEvent {eventId:string;authId:string;createdAt:string}
export interface AuthDeletionProof extends AuthDeletionEvent {sourceId:string;namespace:string;generation:string;barrierOperationId:string}
export interface AuthSeedManifest extends AuthSyncOptions {previousGeneration?:string|null;identities:string[];events:AuthDeletionEvent[]}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function assertAuthUuid(value:unknown):asserts value is string {if(typeof value!=='string'||!uuid.test(value))throw Error('Invalid Auth UUID');}
export function assertAuthEvent(value:unknown):asserts value is AuthDeletionEvent {
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='authId,createdAt,eventId')throw Error('Invalid Auth event');
 const e=value as AuthDeletionEvent;assertAuthUuid(e.eventId);assertAuthUuid(e.authId);
 if(typeof e.createdAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(e.createdAt)||e.createdAt.startsWith('0000')||!Number.isFinite(Date.parse(e.createdAt))||new Date(e.createdAt).toISOString().slice(0,23)!==e.createdAt.slice(0,23))throw Error('Invalid Auth event timestamp');
}
export function assertAuthSyncOptions(o:AuthSyncOptions):void {
 assertAuthUuid(o?.sourceId);assertAuthUuid(o?.generation);
 if(!/^[A-Za-z0-9_-]{1,100}$/.test(o.namespace)||!/^[A-Za-z0-9_-]{1,100}$/.test(o.snapshotId)||!/^[a-f0-9]{64}$/.test(o.catalogHash))throw Error('Invalid Auth sync binding');
}
function manifestJson(value:AuthSeedManifest,o:AuthSyncOptions):string {
 if(!value||typeof value!=='object'||Object.keys(value).some(k=>!['sourceId','namespace','generation','snapshotId','catalogHash','previousGeneration','identities','events'].includes(k)))throw Error('Invalid Auth seed manifest');
 for(const k of ['sourceId','namespace','generation','snapshotId','catalogHash'] as const)if(value[k]!==o[k])throw Error('Auth seed binding mismatch');
 if(value.previousGeneration!=null){assertAuthUuid(value.previousGeneration);if(value.previousGeneration===o.generation)throw Error('Auth restore must change generation');}
 if(!Array.isArray(value.identities)||value.identities.length>1000||!Array.isArray(value.events)||value.events.length>1000)throw Error('Auth seed bound exceeded');
 for(const id of value.identities)assertAuthUuid(id);for(const e of value.events)assertAuthEvent(e);
 if(new Set(value.identities).size!==value.identities.length||new Set(value.events.map(e=>e.eventId)).size!==value.events.length||new Set(value.events.map(e=>e.authId)).size!==value.events.length)throw Error('Duplicate Auth seed identity/event');
 const result=JSON.stringify({...o,previousGeneration:value.previousGeneration??null,identities:[...value.identities].sort(),events:[...value.events].sort((a,b)=>a.eventId.localeCompare(b.eventId))});
 if(new TextEncoder().encode(result).length>262144)throw Error('Auth seed byte bound exceeded');return result;
}
/** A historical orphan: a profile whose Auth user no longer existed in the seed
 * snapshot (owner decision 2026-10-01: treated as deleted). Neither the profile
 * nor its rows are imported; its Auth UUID becomes a terminal barrier. */
export interface AuthOrphan {authId:string;profileId:string}
export function assertAuthOrphans(value:unknown,identities:readonly string[]):asserts value is AuthOrphan[] {
 if(!Array.isArray(value)||value.length>1000)throw Error('Invalid Auth orphan list');
 const confirmed=new Set(identities),auth=new Set<string>(),profiles=new Set<string>();
 for(const x of value){
  if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).sort().join(',')!=='authId,profileId')throw Error('Invalid Auth orphan');
  const o=x as AuthOrphan;assertAuthUuid(o.authId);assertAuthUuid(o.profileId);
  if(confirmed.has(o.authId)||auth.has(o.authId)||profiles.has(o.profileId))throw Error('Auth orphan overlaps a confirmed identity or repeats');
  auth.add(o.authId);profiles.add(o.profileId);
 }
}
/** Deterministic barrier operation id per source and Auth UUID, so a rerun or a
 * restore from a new snapshot names the same barrier. RFC 9562 version 8. */
export async function authOrphanOperationId(o:Pick<AuthSyncOptions,'sourceId'|'namespace'>,authId:string):Promise<string>{
 assertAuthUuid(authId);
 const b=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(['tsukimi-d1-historical-orphan-v1',o.sourceId,o.namespace,authId].join('\n')))).slice(0,16);
 b[6]=(b[6]!&0x0f)|0x80;b[8]=(b[8]!&0x3f)|0x80;const h=[...b].map(x=>x.toString(16).padStart(2,'0')).join('');
 return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
}
function receipts(value:unknown,count:number,readOnly=false):Record<string,unknown>[][] {
 if(!Array.isArray(value)||value.length!==count||new TextEncoder().encode(JSON.stringify(value)).length>16384)throw Error('Unknown Auth sync receipt');
 let reads=0,writes=0;const rows=value.map(x=>{
  if(x?.success!==true||!Array.isArray(x.results)||x.results.length>1||!x.meta||['rows_read','rows_written','size_after'].some(k=>!Number.isSafeInteger(x.meta[k])||x.meta[k]<0))throw Error('Unknown Auth sync receipt');
  reads+=x.meta.rows_read;writes+=x.meta.rows_written;return x.results as Record<string,unknown>[];
 });if(reads>100000||writes>20000||(readOnly&&writes!==0))throw Error('Auth sync receipt budget exceeded');return rows;
}
export function createAuthIdentitySync(binding:Binding,options:AuthSyncOptions){
 assertAuthSyncOptions(options);const o=Object.freeze({sourceId:options.sourceId,namespace:options.namespace,generation:options.generation,snapshotId:options.snapshotId,catalogHash:options.catalogHash});
 const batch=async(sql:Array<[string,unknown[]]>,signal?:AbortSignal,readOnly=false)=>receipts(await withD1YouTubeCommit(5000,()=>binding.batch(sql.map(([s,v])=>binding.prepare(s).bind(...v))),signal),sql.length,readOnly);
 const where='id=1 AND source_id=? AND namespace=? AND generation=? AND snapshot_id=? AND catalog_hash=?';
 const values=[o.sourceId,o.namespace,o.generation,o.snapshotId,o.catalogHash];
 const proofSelect=`SELECT r.event_id,r.auth_id,r.created_at,r.barrier_operation_id FROM app_auth_delivery_receipt r JOIN app_auth_identity_tombstone t ON t.auth_id=r.auth_id AND t.operation_id=r.barrier_operation_id WHERE r.generation=? AND r.event_id=? AND r.source_id=? AND r.namespace=? AND NOT EXISTS(SELECT 1 FROM app_auth_identity WHERE id=r.auth_id) AND NOT EXISTS(SELECT 1 FROM public__user_profile WHERE supabase_user_id=r.auth_id) AND EXISTS(SELECT 1 FROM app_auth_sync_control WHERE ${where})`;
 function proof(row:Record<string,unknown>|undefined,e:AuthDeletionEvent):AuthDeletionProof|null{
  if(!row)return null;
  if(row.event_id!==e.eventId||row.auth_id!==e.authId||row.created_at!==e.createdAt)throw Error('Auth event receipt identity conflict');assertAuthUuid(row.barrier_operation_id);
  return {...e,sourceId:o.sourceId,namespace:o.namespace,generation:o.generation,barrierOperationId:row.barrier_operation_id};
 }
 const select=(e:AuthDeletionEvent):[string,unknown[]]=>[proofSelect,[o.generation,e.eventId,o.sourceId,o.namespace,...values]];
 return {
  async assertReady(signal?:AbortSignal){const r=await batch([[`SELECT phase FROM app_auth_sync_control WHERE ${where}`,values]],signal,true);if(r[0]?.[0]?.phase!=='identity-ready')throw Error('Auth seed/restore barrier is closed or mismatched');},
  async inspect(e:AuthDeletionEvent,signal?:AbortSignal){assertAuthEvent(e);const r=await batch([select(e)],signal,true);return proof(r[0]?.[0],e);},
  async deliver(e:AuthDeletionEvent,signal?:AbortSignal){
   assertAuthEvent(e);
   const r=await batch([
    [`INSERT INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) SELECT ?, (SELECT id FROM public__user_profile WHERE supabase_user_id=?), ? WHERE NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=?) AND EXISTS(SELECT 1 FROM app_auth_sync_control WHERE ${where})`,[e.authId,e.authId,e.eventId,e.authId,...values]],
    [`INSERT INTO app_auth_delivery_receipt(generation,event_id,source_id,namespace,auth_id,created_at,barrier_operation_id) SELECT ?,?,?,?,?,?,operation_id FROM app_auth_identity_tombstone WHERE auth_id=?`,[o.generation,e.eventId,o.sourceId,o.namespace,e.authId,e.createdAt,e.authId]],select(e),
   ],signal);const p=proof(r[2]?.[0],e);if(!p)throw Error('Auth deletion unconfirmed');return p;
  },
  /** Explicit finite operator seed. Obtain confirmed IDs from the SAME
   * repeatable-read source snapshot as the application export
   * (source-auth-seed.sql). With no source outbox (owner decision 2026-10-01)
   * the manifest's events are empty; deletions settle D1 first by runbook.
   * previousGeneration is the CAS token for restore; never reuse a generation. */
  async inspectSeed(manifest:AuthSeedManifest,signal?:AbortSignal){
   const json=manifestJson(manifest,o),r=await batch([[`SELECT phase,manifest=? AS matches FROM app_auth_sync_control WHERE ${where}`,[json,...values]]],signal,true),row=r[0]?.[0];
   if(!row)return null;if(row.matches!==1)throw Error('Auth seed manifest conflict');if(!['closed','identity-ready'].includes(String(row.phase)))throw Error('Unknown Auth seed phase');return {phase:row.phase as 'closed'|'identity-ready'};
  },
  async seed(manifest:AuthSeedManifest,signal?:AbortSignal){
   const json=manifestJson(manifest,o),previous=manifest.previousGeneration??null;
   const r=await batch([
    [`INSERT INTO app_auth_sync_control(id,source_id,namespace,generation,snapshot_id,catalog_hash,manifest,phase) VALUES(1,?,?,?,?,?,?,'closed') ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,snapshot_id=excluded.snapshot_id,catalog_hash=excluded.catalog_hash,manifest=excluded.manifest,phase='closed' WHERE app_auth_sync_control.source_id=excluded.source_id AND app_auth_sync_control.namespace=excluded.namespace AND app_auth_sync_control.generation=? AND app_auth_sync_control.generation<>excluded.generation`,[...values,json,previous]],
    [`INSERT INTO app_auth_identity(id) SELECT value FROM json_each(?,'$.identities') WHERE EXISTS(SELECT 1 FROM app_auth_sync_control WHERE ${where} AND manifest=? AND phase='closed') AND NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=value) ON CONFLICT(id) DO NOTHING`,[json,...values,json]],
    [`SELECT manifest=? AS matches FROM app_auth_sync_control WHERE ${where}`,[json,...values]],
   ],signal);if(r[2]?.[0]?.matches!==1)throw Error('Auth seed generation/manifest conflict');
  },
  /** Terminal barriers for historical orphans, in one batch, only while this
   * exact manifest's seed is closed. Idempotent: existing barriers (including an
   * earlier D1-first deletion) are kept, never replaced. profile_id is NULL
   * because the orphan profile is never imported. */
  async barrierOrphans(manifest:AuthSeedManifest,orphans:AuthOrphan[],signal?:AbortSignal){
   const json=manifestJson(manifest,o);assertAuthOrphans(orphans,manifest.identities);
   if(!orphans.length)return {tombstones:0};
   const pairs=JSON.stringify(await Promise.all(orphans.map(async x=>[x.authId,await authOrphanOperationId(o,x.authId)]))),ids=JSON.stringify(orphans.map(x=>x.authId));
   const r=await batch([
    [`INSERT INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) SELECT json_extract(p.value,'$[0]'),NULL,json_extract(p.value,'$[1]') FROM json_each(?) p WHERE NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone t WHERE t.auth_id=json_extract(p.value,'$[0]')) AND EXISTS(SELECT 1 FROM app_auth_sync_control WHERE ${where} AND manifest=? AND phase='closed')`,[pairs,...values,json]],
    [`SELECT count(*) AS n FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM app_auth_identity_tombstone t WHERE t.auth_id=j.value)`,[ids]],
   ],signal);
   if(r[1]?.[0]?.n!==orphans.length)throw Error('Auth historical orphan barriers incomplete; the seed must be closed and pinned to this manifest');
   return {tombstones:orphans.length};
  },
  /** Read-only: how many of these orphans already carry a terminal barrier. */
  async inspectOrphans(orphans:AuthOrphan[],signal?:AbortSignal){
   if(!Array.isArray(orphans)||orphans.length>1000)throw Error('Invalid Auth orphan list');for(const x of orphans)assertAuthUuid(x?.authId);
   if(!orphans.length)return 0;
   const r=await batch([[`SELECT count(*) AS n FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM app_auth_identity_tombstone t WHERE t.auth_id=j.value)`,[JSON.stringify(orphans.map(x=>x.authId))]]],signal,true);
   const n=r[0]?.[0]?.n;if(!Number.isSafeInteger(n))throw Error('Unknown Auth sync receipt');return n as number;
  },
  async finishSeed(manifest:AuthSeedManifest,signal?:AbortSignal){
   const json=manifestJson(manifest,o);
   const r=await batch([
    [`WITH seed_ids AS MATERIALIZED (SELECT value FROM json_each(?,'$.identities')) UPDATE app_auth_sync_control SET phase='identity-ready' WHERE ${where} AND manifest=? AND EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND NOT EXISTS(SELECT 1 FROM app_auth_identity a WHERE a.id NOT IN (SELECT value FROM seed_ids)) AND NOT EXISTS(SELECT 1 FROM public__user_profile p WHERE p.supabase_user_id NOT IN (SELECT value FROM seed_ids)) AND NOT EXISTS(SELECT 1 FROM seed_ids i WHERE NOT EXISTS(SELECT 1 FROM app_auth_identity WHERE id=i.value) AND NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=i.value)) AND NOT EXISTS(SELECT 1 FROM json_each(?,'$.events') e WHERE NOT EXISTS(SELECT 1 FROM app_auth_delivery_receipt r WHERE r.generation=? AND r.event_id=json_extract(e.value,'$.eventId') AND r.auth_id=json_extract(e.value,'$.authId') AND r.created_at=json_extract(e.value,'$.createdAt') AND r.source_id=? AND r.namespace=?))`,[json,...values,json,o.snapshotId,o.catalogHash,json,o.generation,o.sourceId,o.namespace]],
    [`SELECT phase FROM app_auth_sync_control WHERE ${where} AND manifest=?`,[...values,json]],
   ],signal);if(r[1]?.[0]?.phase!=='identity-ready')throw Error('Auth seed/import/deletion reconciliation incomplete');
  },
 };
}
export type AuthIdentitySync=ReturnType<typeof createAuthIdentitySync>;
