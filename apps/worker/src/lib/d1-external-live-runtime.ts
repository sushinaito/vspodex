import type {AnyD1Database} from 'drizzle-orm/d1';
import type {NativeExternalLiveQueue,NativeExternalLiveFinisher,NativeExternalHistory,NativeExternalLiveCupWindows} from '@tsukimi/db';
import {createD1ExternalLiveQueue,createD1ExternalLiveFinisher,createD1ExternalHistoryStore,createD1ExternalLiveCupWindows,reserveExternalRefresh} from '@tsukimi/db/d1';
import type {NativeYouTubeLiveRefreshStore} from './youtube-live-refresh-budget';
import type {WorkerYouTubeQuotaRuntime} from './youtube-quota-runtime';
export interface NativeExternalLiveRuntime extends NativeExternalLiveQueue,NativeExternalLiveFinisher,NativeExternalHistory,NativeExternalLiveCupWindows,NativeYouTubeLiveRefreshStore {}
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
/** Explicit inert composition. The daemon must supply and install the same
 * native quota runtime for its actual provider adapter before dispatching. */
export function createD1ExternalLiveRuntime(binding:Binding,quota:Pick<WorkerYouTubeQuotaRuntime,'snapshot'>):NativeExternalLiveRuntime{
 if(typeof quota?.snapshot!=='function')throw Error('A native external-live quota snapshot is required');
 return{...createD1ExternalLiveQueue(binding),...createD1ExternalLiveFinisher(binding),...createD1ExternalHistoryStore(binding),...createD1ExternalLiveCupWindows(binding),refreshBudgetStorage:'d1',quotaSnapshot:()=>quota.snapshot(),reserveRefresh:(units,viewer)=>reserveExternalRefresh(binding,'youtube',units,viewer)};
}
