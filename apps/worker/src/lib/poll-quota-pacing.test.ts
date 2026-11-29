import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { youtubeQuotaDay } from '@tsukimi/platform';
import { createPollQuotaPacer, decidePollQuota, backgroundQuotaLimit } from './poll-quota';

const capacity = { batch: 8, tickMs: 30_000 };
const quota = (at: number, unitsUsed: number, backgroundUnitsUsed=unitsUsed) => ({ unitsUsed, backgroundUnitsUsed, limit:60_000,
  mode:'normal' as const, usageDate:youtubeQuotaDay(new Date(at)) });
const options = (at: number) => ({...capacity,now:new Date(at)});

describe('background quota pacing', () => {
  it('matches the SQL lane ceilings, including lower configured limits', () => {
    const sql=readFileSync(new URL('../../../../packages/db/migrations/0103_youtube_comments_reserve.sql',import.meta.url),'utf8');
    expect(sql).toContain('ceiling:=LEAST(57000,floor(p_daily_limit*0.95)::integer)');
    expect(sql).toContain('background_ceiling:=LEAST(50980,ceiling-6020)');
    expect(backgroundQuotaLimit(60_000)).toBe(50_680);
    expect(backgroundQuotaLimit(10_000)).toBe(3180);
    for(const limit of [0,-1,NaN,Infinity,60_001])expect(backgroundQuotaLimit(limit)).toBe(0);
  });
  it('paces the real incident balance instead of authorizing the old 7,290-unit projection', () => {
    const at=Date.parse('2026-09-27T05:00:26Z');
    const decision=decidePollQuota(quota(at,49_318),options(at));
    expect(decision.backgroundLimit).toBe(50_680);
    expect(decision.rolloverReserveUnits).toBeGreaterThanOrEqual(96);
    expect(decision.pollsPerTick).toBeGreaterThan(0);
    expect(decision.pollsPerTick).toBeLessThan(3);
  });
  it('fails closed for unknown/exhausted usage, stale days and invalid capacity', () => {
    const at=Date.parse('2026-09-27T05:00:00Z');
    for(const used of [50_980,57_000,Infinity,NaN,-1]) {
      expect(createPollQuotaPacer().take(quota(at,used),options(at))).toBe(0);
    }
    expect(createPollQuotaPacer().take({...quota(at,0),usageDate:'2026-09-25'},options(at))).toBe(0);
    for(const bad of [{batch:0},{tickMs:0},{tickMs:0.5}]) {
      expect(createPollQuotaPacer().take(quota(at,0),{...options(at),...bad})).toBe(0);
    }
  });
  it('does not create catch-up credit on repeated calls, suspension, restart or clock reversal', () => {
    const at=Date.parse('2026-09-27T05:00:00Z'),pacer=createPollQuotaPacer();
    const take=(t:number)=>pacer.take(quota(t,49_000),options(t));
    expect(take(at)).toBeLessThan(3);
    expect(take(at)).toBe(0);
    expect(take(at-1)).toBe(0);
    expect(take(at+600_000)).toBeLessThanOrEqual(3);
    expect(createPollQuotaPacer().take(quota(at,49_000),options(at))).toBeLessThan(3);
  });
  it('recovers after an invalid clock sample without banking credit', () => {
    const at=Date.parse('2026-09-27T05:00:00Z'),pacer=createPollQuotaPacer();
    expect(pacer.take(quota(at,0),{...capacity,now:new Date(NaN)})).toBe(0);
    expect(pacer.take(quota(at,0),options(at))).toBe(8);
  });
  it.each(['stale day','unknown ledger','invalid capacity','exhausted budget'])('recovers from a rejected future sample: %s', reason => {
    const at=Date.parse('2026-09-27T05:00:00Z'),future=at+86_400_000,pacer=createPollQuotaPacer();
    expect(pacer.take(quota(at,49_018),options(at))).toBe(2);
    const rejectedQuota=reason==='stale day' ? quota(at,49_018)
      : quota(future,reason==='unknown ledger' ? Infinity : reason==='exhausted budget' ? 50_980 : 49_018);
    const rejectedCapacity={...options(future),...(reason==='invalid capacity' ? {batch:0} : {})};
    expect(pacer.take(rejectedQuota,rejectedCapacity)).toBe(0);
    expect(pacer.take(quota(at+30_000,49_018),options(at+30_000))).toBe(2);
    expect(pacer.take(quota(at+30_000,49_018),options(at+30_000))).toBe(0);
  });
  it('discards fractional credit on rejection and resumes without catch-up credit', () => {
    const at=Date.parse('2026-09-27T05:00:00Z'),pacer=createPollQuotaPacer();
    expect(pacer.take(quota(at,48_700),options(at))).toBe(2);
    expect(pacer.take(quota(at,48_700),options(at+86_400_000))).toBe(0);
    expect(pacer.take(quota(at+600_000,48_700),options(at+600_000))).toBe(2);
  });
  it('resumes on increasing corrected ticks after an accepted same-day forward clock jump', () => {
    const at=Date.parse('2026-09-27T05:00:00Z'),pacer=createPollQuotaPacer();
    let used=49_018;
    const take=(t:number)=>{const slots=pacer.take(quota(t,used),options(t));used+=slots*3;return slots;};
    expect(take(at)).toBe(2);
    expect(take(at+3_600_000)).toBe(4);
    expect(used).toBe(49_036);
    expect(take(at+30_000)).toBe(0);
    expect(take(at+30_000)).toBe(0);
    for(const elapsed of [60_000,90_000,120_000]){
      expect(take(at+elapsed)).toBe(2);
      expect(take(at+elapsed)).toBe(0);
    }
  });
  it('clears credit on rollback and earns only elapsed corrected time, capped at one tick', () => {
    const at=Date.parse('2026-09-27T05:00:00Z'),pacer=createPollQuotaPacer();
    const take=(elapsed:number)=>pacer.take(quota(at+elapsed,48_700),options(at+elapsed));
    expect(take(0)).toBe(2);
    expect(take(3_600_000)).toBe(5);
    expect(take(30_000)).toBe(0);
    expect(take(35_000)).toBe(0);
    expect(take(40_000)).toBe(0);
    expect(take(45_000)).toBe(1);
    expect(take(45_000)).toBe(0);
    expect(take(600_000)).toBe(2);
  });
});

// A hosted browser cannot safely exhaust real quota. These isolated full-day
// replays charge <=3 requests/snapshot, fast observer traffic, existing optional
// consumers, a 30s-old read, one restart and the real adjacent-day admission rule.
describe('Pacific day admission and fair-roster replay',()=>{
  it.each([
    ['2026-03-08T08:00:00Z','2026-03-09T07:00:00Z'],
    ['2026-09-26T07:00:00Z','2026-09-27T07:00:00Z'],
    ['2026-11-01T07:00:00Z','2026-11-02T08:00:00Z'],
  ])('keeps 33 channels fresh on %s through %s without exhausting the lane', (start,end)=>{
    const from=Date.parse(start),reset=Date.parse(end);
    let pacer=createPollQuotaPacer(),ordinary=0,status=0,yesterday=0,cachedUsed=0,cachedBackground=0;
    const last=Array.from({length:33},()=>from),seen=new Set<number>();
    let worstAge=0,denied=0,finalHourPolls=0;
    for(let at=from;at<reset+120_000;at+=30_000) {
      if(at===reset){yesterday=ordinary;ordinary=0;status=0;cachedUsed=0;cachedBackground=0;}
      status+=2;
      // ~6k optional units over18h, stopping at the actual background soft gate.
      if(at<from+18*3600_000 && (at-from)%300_000===0 && ordinary<50_680*0.8)ordinary+=28;
      if(at-from===12*3600_000)pacer=createPollQuotaPacer();
      const count=pacer.take(quota(at,cachedUsed,cachedBackground),options(at));
      expect(count).toBeGreaterThanOrEqual(0);expect(count).toBeLessThanOrEqual(8);
      const rows=last.map((time,id)=>({time,id})).sort((a,b)=>a.time-b.time||a.id-b.id).slice(0,count);
      for(const row of rows){
        if(ordinary+3>50_680 || (at>=reset && yesterday+3>50_680)){denied++;continue;}
        ordinary+=3;if(at>=reset)yesterday+=3;
        last[row.id]=at;seen.add(row.id);
        if(at>=reset-3600_000 && at<reset)finalHourPolls++;
      }
      cachedUsed=ordinary+status;
      cachedBackground=ordinary;
      worstAge=Math.max(worstAge,...last.map(t=>at-t));
    }
    expect(denied).toBe(0);expect(seen.size).toBe(33);
    expect(finalHourPolls).toBeGreaterThan(33*6);
    expect(worstAge).toBeLessThan(600_000);
    expect(yesterday).toBeLessThanOrEqual(50_680);
  });
  it('keeps polling after a late-day reservation cutover, with a bounded freshness tradeoff',()=>{
    const start=Date.parse('2026-09-27T05:00:00Z'),end=Date.parse('2026-09-27T07:00:00Z');
    const pacer=createPollQuotaPacer();let used=49_318,worstAge=0;
    const last=Array.from({length:33},()=>start);
    for(let at=start;at<end;at+=30_000){
      const count=pacer.take(quota(at,used),options(at));
      for(const row of last.map((time,id)=>({time,id})).sort((a,b)=>a.time-b.time||a.id-b.id).slice(0,count)){
        last[row.id]=at;used+=3;
      }
      if((at-start)%300_000===0)used++;
      worstAge=Math.max(worstAge,...last.map(t=>at-t));
    }
    expect(used).toBeLessThan(50_680);expect(worstAge).toBeLessThanOrEqual(660_000);
    expect(last.every(t=>t>end-660_000)).toBe(true);
  });
});
