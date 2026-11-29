import {assertAuthSyncOptions,D1_CATALOG_HASH,type AuthSyncOptions} from '@tsukimi/db/d1';
export interface AuthIdentityDeliveryConfig extends AuthSyncOptions {sourceUrl:string}
/** Parse ALL inputs before a pool is constructed. No visitor/request switches. */
export function parseAuthIdentityDeliveryConfig(env:NodeJS.ProcessEnv):AuthIdentityDeliveryConfig|undefined {
 if(env.D1_AUTH_SYNC_ENABLED===undefined||env.D1_AUTH_SYNC_ENABLED==='0')return undefined;
 if(env.D1_AUTH_SYNC_ENABLED!=='1'||env.WORKER_DATABASE_BACKEND!=='d1')throw Error('Invalid Auth sync configuration');
 const o={sourceId:env.D1_AUTH_SOURCE_ID??'',namespace:env.D1_WORKER_NAMESPACE??'',generation:env.D1_AUTH_GENERATION??'',snapshotId:env.D1_IMPORT_SNAPSHOT_ID??'',catalogHash:env.D1_AUTH_CATALOG_HASH??D1_CATALOG_HASH,sourceUrl:env.D1_AUTH_SYNC_SOURCE_URL??''};
 try{assertAuthSyncOptions(o);if(o.catalogHash!==D1_CATALOG_HASH)throw Error();const u=new URL(o.sourceUrl);if(!['postgres:','postgresql:'].includes(u.protocol)||!u.username||!u.password||!u.hostname||u.searchParams.get('sslmode')!=='verify-full')throw Error();}catch{throw Error('Invalid Auth sync configuration');}return Object.freeze(o);
}
