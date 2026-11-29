import {test,expect} from 'vitest';
import {createPollCapacityMonitor} from './poll-capacity';
test('reports eligible backlog separately from selected lag without a database read',()=>{
 const monitor=createPollCapacityMonitor(),now=Date.parse('2026-09-19T12:00:00Z');
 const rows=[{platform:'youtube' as const,last_polled_at:new Date(now-150_000),poll_interval_seconds:30,due_count:17},
 {platform:'youtube' as const,last_polled_at:new Date(now-90_000).toISOString(),poll_interval_seconds:30,due_count:17}];
 monitor.record(rows,2,now);expect(monitor.snapshot()).toMatchObject({dueEligibleLinks:17,selected:2,fullBatchStreak:1,byInterval:[{platform:'youtube',intervalSeconds:30,selected:2,worstOverdueSeconds:120}]});
 const snapshot=monitor.snapshot();snapshot.byInterval[0]!.selected=999;expect(monitor.snapshot().byInterval[0]!.selected).toBe(2);
 monitor.record([],2,now+30_000);expect(monitor.snapshot()).toMatchObject({dueEligibleLinks:0,fullBatchStreak:0,byInterval:[]});
});
test('never-polled links have unknown lag rather than a fabricated number',()=>{
 const monitor=createPollCapacityMonitor();monitor.record([{platform:'twitch',last_polled_at:null,poll_interval_seconds:120,due_count:1}],8);
 expect(monitor.snapshot().byInterval[0]!.worstOverdueSeconds).toBeNull();
});
