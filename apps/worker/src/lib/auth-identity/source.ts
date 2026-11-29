import postgres from 'postgres';
import {assertAuthUuid,withD1YouTubeCommit,type AuthDeletionProof} from '@tsukimi/db/d1';
import {parseAuthIdentityDeliveryConfig,type AuthIdentityDeliveryConfig} from './config';
import {parseAuthClaim,type AuthDeletionSource} from './delivery';
/** Dedicated authenticated login, execute-only private RPCs. Lazy pool, max one
 * connection, no retry loop. Driver/server deadlines do not imply rollback. */
export function createAuthDeletionSource(config:AuthIdentityDeliveryConfig):AuthDeletionSource {
 // Defense against direct internal construction bypassing the root parser.
 parseAuthIdentityDeliveryConfig({WORKER_DATABASE_BACKEND:'d1',D1_AUTH_SYNC_ENABLED:'1',D1_AUTH_SOURCE_ID:config.sourceId,D1_WORKER_NAMESPACE:config.namespace,D1_AUTH_GENERATION:config.generation,D1_IMPORT_SNAPSHOT_ID:config.snapshotId,D1_AUTH_CATALOG_HASH:config.catalogHash,D1_AUTH_SYNC_SOURCE_URL:config.sourceUrl});
 const sql=postgres(config.sourceUrl,{max:1,idle_timeout:0,connect_timeout:5,ssl:'verify-full',prepare:false,connection:{statement_timeout:5000,lock_timeout:1000,application_name:'d1-auth-deletion-delivery'}});
 let closed=false;
 async function call(name:'claim'|'inspect_claim'|'ack',claimId:string,proofs:AuthDeletionProof[]|undefined,signal?:AbortSignal){
  assertAuthUuid(claimId);if(closed)throw Error('Auth source is closed');signal?.throwIfAborted();
  const args: string[]=[config.sourceId,config.namespace,claimId];if(proofs){if(proofs.length>5||Buffer.byteLength(JSON.stringify(proofs))>4096)throw Error('Auth acknowledgement bound');args.push(JSON.stringify(proofs));}
  const query=sql.unsafe('SELECT d1_auth_bridge.'+name+'($1::uuid,$2::text,$3::uuid'+(proofs?',$4::text::jsonb':'')+') AS value',args);
  const stop=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(5000)]);
  const abort=()=>{try{query.cancel();}catch{/* The original operation remains uncertain. */}};stop.addEventListener('abort',abort,{once:true});
  try{const result=await withD1YouTubeCommit(5000,async()=>await query,stop);stop.throwIfAborted();const row=result[0];if(result.length!==1||!row||Object.keys(row).join(',')!=='value'||Buffer.byteLength(JSON.stringify(row.value))>2048)throw Error('Unknown Auth source receipt');return row.value as unknown;}
  finally{stop.removeEventListener('abort',abort);}
 }
 return {
  async claim(id,signal){return parseAuthClaim(await call('claim',id,undefined,signal),config)},
  async inspect(id,signal){return parseAuthClaim(await call('inspect_claim',id,undefined,signal),config)},
  async ack(id,proofs,signal){
   const value=await call('ack',id,proofs,signal) as Record<string,unknown>;
   if(!value||Object.keys(value).sort().join(',')!=='acknowledged,claimId,namespace,sourceId'||value.sourceId!==config.sourceId||value.namespace!==config.namespace||value.claimId!==id||value.acknowledged!==proofs.length)throw Error('Unknown Auth acknowledgement receipt');
  },
  async close(){if(!closed){closed=true;await sql.end({timeout:5})}},
 };
}
