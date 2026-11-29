import {currentQueryAbortSignal} from '@tsukimi/db';
import {createD1AuthIdentityStore as createSharedStore,type AuthIdentityDeletion} from '@tsukimi/db/d1';

export type {AuthIdentityDeletion,AuthIdentityTombstone,AuthIdentityTarget} from '@tsukimi/db/d1';

/** The D1 terminal deletion barrier lives in `@tsukimi/db/d1` so the worker's
 * operator command (`tsukimi-worker auth-identity-delete`) uses the same code.
 * Here each call defaults to the request's ambient query abort signal.
 * Trusted operator storage only: never a public server action or endpoint. */
export function createD1AuthIdentityStore(binding:Parameters<typeof createSharedStore>[0]) {
  const store=createSharedStore(binding);
  return {
    deleteIdentity:(input:AuthIdentityDeletion,signal?:AbortSignal)=>store.deleteIdentity(input,signal??currentQueryAbortSignal()),
    findDeletion:(input:AuthIdentityDeletion,signal?:AbortSignal)=>store.findDeletion(input,signal??currentQueryAbortSignal()),
    drainDeletion:(input:AuthIdentityDeletion,signal?:AbortSignal)=>store.drainDeletion(input,signal??currentQueryAbortSignal()),
    inspectTarget:(input:AuthIdentityDeletion,signal?:AbortSignal)=>store.inspectTarget(input,signal??currentQueryAbortSignal()),
  };
}
