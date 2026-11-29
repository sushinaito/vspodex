import {skipBuildTimeQuery} from '@/lib/db/build-time';
import {getPerformanceReviewStore} from '@/lib/music/performance-review-store';
export type {PendingPerformanceRow,SongSuggestion} from '@/lib/music/performance-review-store';
const PAGE_SIZE=50;
export async function countPendingPerformances():Promise<number> {
 if(skipBuildTimeQuery())return 0;
 return getPerformanceReviewStore().countPendingPerformances();
}
export async function reasonBreakdown() {
 if(skipBuildTimeQuery())return [];
 return getPerformanceReviewStore().reasonBreakdown();
}
export async function listPendingPerformances(opts:{page:number;reasonFilter:string|null}) {
 if(skipBuildTimeQuery())return {rows:[],pageSize:PAGE_SIZE};
 return getPerformanceReviewStore().listPendingPerformances(opts);
}
/** Keep PostgreSQL trigram semantics; native long search awaits its index. */
export async function searchSongs(q:string,limit=10) {
 const trimmed=q.trim();
 if(!trimmed)return [];
 return getPerformanceReviewStore().searchSongs(trimmed,limit);
}
