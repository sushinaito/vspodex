import {
  selectWebsubRenewals,claimWebsubRenewal,
  type WebsubRenewalCandidate,type WebsubRenewalOptions,
} from '@tsukimi/db/d1';

/** Explicit worker storage boundary. Supplying this store changes no global
 * database, environment flag, provider cadence or deployment binding.
 */
export interface WebsubRenewalStore {
  select(options:WebsubRenewalOptions,signal:AbortSignal):Promise<WebsubRenewalCandidate[]>;
  claim(candidate:WebsubRenewalCandidate,options:WebsubRenewalOptions,signal:AbortSignal):Promise<boolean>;
}
export function createD1WebsubRenewalStore(binding:Parameters<typeof selectWebsubRenewals>[0]):WebsubRenewalStore {
  return {
    select:(options,signal)=>selectWebsubRenewals(binding,options,signal),
    claim:(candidate,options,signal)=>claimWebsubRenewal(binding,candidate,options,signal),
  };
}
