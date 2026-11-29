import {parseAuthIdentityDeliveryConfig} from './auth-identity/config';
import {createAuthDeletionSource} from './auth-identity/source';
import {parseAuthAdminConfig} from './auth-identity/reconcile';
import { D1_CATALOG_HASH, POSTGRES_TEXT_PROFILE } from '@tsukimi/db/d1';
import { createRemoteD1 } from '@tsukimi/db/d1/remote';
import { createD1WorkerRuntime } from './d1-worker-runtime';
import { attachD1TransportMeter } from './d1-transport-meter';
import { createD1Fetch } from './d1-fetch';

/** Process configuration only. Construction is inert; startup verifies the
 * compiled schema and explicit import identity before admitting any work.
 */
export function selectWorkerBackend(env: NodeJS.ProcessEnv = process.env) {
  const authConfig = parseAuthIdentityDeliveryConfig(env);
  const backend = env.WORKER_DATABASE_BACKEND || 'postgres';
  if (backend === 'postgres') return undefined;
  // Read only by the native daily reconciliation; validated here, before any I/O.
  const authAdmin = parseAuthAdminConfig(env);
  if (backend !== 'd1') throw new Error('Invalid worker database backend');
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Missing native worker configuration: ${name}`);
    return value;
  };
  const binding = createRemoteD1({
    url: required('D1_WORKER_URL'),
    namespace: required('D1_WORKER_NAMESPACE'),
    secret: required('D1_WORKER_SECRET'),
    // Request meter (R6): every attempt, per producer label; /monitor d1Transport.
    onDispatch: attachD1TransportMeter(),
    // Warm keep-alive connections: new connections carried most of the
    // Render->Cloudflare latency tail (see d1-fetch.ts).
    fetch: createD1Fetch(),
  });
  const snapshotId=required('D1_IMPORT_SNAPSHOT_ID');
  if(!/^[A-Za-z0-9_-]{1,100}$/.test(snapshotId))throw Error('Invalid native worker import configuration');
  return createD1WorkerRuntime(binding, {
    textProfile: POSTGRES_TEXT_PROFILE.id,
    catalogHash: D1_CATALOG_HASH,
    snapshotId,
    // Read only here, in D1 mode; the runtime opens reviewer writes for exactly 'on'.
    reviewWrites:env.REVIEW_NATIVE_WRITES,
    ...(authConfig?{authSync:{config:authConfig,source:createAuthDeletionSource(authConfig)}}:{}),
    ...(authAdmin?{authAdmin}:{}),
  });
}
