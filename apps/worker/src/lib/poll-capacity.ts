import type { Platform } from '@tsukimi/db';
type Selection = { platform:Platform;last_polled_at:Date|string|null;poll_interval_seconds:number;due_count:number };
export function createPollCapacityMonitor() {
  let state:{measuredAt:string|null;dueEligibleLinks:number;selected:number;fullBatchStreak:number;byInterval:Array<{platform:Platform;intervalSeconds:number;selected:number;worstOverdueSeconds:number|null}>}=
    {measuredAt:null,dueEligibleLinks:0,selected:0,fullBatchStreak:0,byInterval:[]};
  return {
    record(rows:Selection[],batch:number,now=Date.now()) {
      const groups=new Map<string,{platform:Platform;intervalSeconds:number;selected:number;worstOverdueSeconds:number|null}>();
      for(const row of rows) {
        const key=`${row.platform}:${row.poll_interval_seconds}`;
        const item=groups.get(key)??{platform:row.platform,intervalSeconds:row.poll_interval_seconds,selected:0,worstOverdueSeconds:0};
        item.selected++;
        const timestamp=row.last_polled_at===null?NaN:new Date(row.last_polled_at).getTime();
        if(!Number.isFinite(timestamp))item.worstOverdueSeconds=null;
        else if(item.worstOverdueSeconds!==null)item.worstOverdueSeconds=Math.max(item.worstOverdueSeconds,Math.floor((now-timestamp)/1000)-row.poll_interval_seconds,0);
        groups.set(key,item);
      }
      state={measuredAt:new Date(now).toISOString(),dueEligibleLinks:rows[0]?.due_count??0,selected:rows.length,
        fullBatchStreak:rows.length>=batch?Math.min(state.fullBatchStreak+1,1_000_000):0,byInterval:[...groups.values()]};
    },
    snapshot:()=>({...state,byInterval:state.byInterval.map(row=>({...row}))}),
  };
}
export const pollCapacityMonitor=createPollCapacityMonitor();
