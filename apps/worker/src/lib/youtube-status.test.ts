import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db',()=>({db:vi.fn()}));
vi.mock('./revalidate',()=>({pushRevalidate:vi.fn()}));
vi.mock('./log',()=>({log:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}));
import type { StatusFrameDependencies } from './youtube-status';
import type { YouTubeStatusCandidate, YouTubeStatusResult } from '@tsukimi/platform';
let runFrame: typeof import('./youtube-status').runYouTubeStatusFrame;
let youtubeStatusHealth: typeof import('./youtube-status').youtubeStatusHealth;
const now=Date.parse('2026-09-22T12:00:00Z'),frame=now/30_000;
const owner='UC'+'a'.repeat(22);
function setup(count:number) {
  const work=Array.from({length:count},(_,i):YouTubeStatusCandidate=>[String(i).padStart(11,'0'),owner,0]);
  const claim=vi.fn(async()=>({receipt:{mode:'fast',generation:1,frame,overflow:false,work,
    legacy:false,bucket:'ordinary' as const,keySuffix:'key123',attempts:Math.ceil(count/50),serverNowMs:now,
    expiresAtMs:now+10_000,day:'2026-09-22',chargedDays:['2026-09-22']},serverNowMs:now}));
  const fetch=vi.fn<StatusFrameDependencies['fetch']>(async(batch)=>batch.map(c=>({
    video:c[0],channel:c[1],start:'2026-09-22T11:59:00Z',end:null,archive:true,
  })));
  const apply=vi.fn<StatusFrameDependencies['apply']>(async(_generation,observations)=>observations.length),changed=vi.fn();
  const deps={claim,fetch,apply,changed,clock:{wall:()=>Date.now(),monotonic:()=>Date.now()-now}} satisfies StatusFrameDependencies;
  return {deps,claim,fetch,apply,changed};
}
function runYouTubeStatusFrame(f:number,key:string,signal:AbortSignal,deps:StatusFrameDependencies) {
  return runFrame({frame:f,dispatchAt:deps.clock.monotonic(),expiresAt:deps.clock.monotonic()+f*30_000+10_000-Date.now()},key,signal,deps);
}
beforeEach(async()=>{vi.useFakeTimers();vi.setSystemTime(now);vi.resetModules();
  ({runYouTubeStatusFrame:runFrame,youtubeStatusHealth}=await import('./youtube-status'));});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('known-video status frame',()=>{
  it('is degraded and alertable before the first frame establishes a mode',()=>{
    expect(youtubeStatusHealth()).toMatchObject({mode:'unknown',degraded:true,alertable:true});
  });
  it.each([0,1,50,51,100])('batches %i IDs independently of channel count',async count=>{
    const {deps,fetch,apply,changed}=setup(count);
    await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
    expect(fetch).toHaveBeenCalledTimes(Math.ceil(count/50));
    for (const call of fetch.mock.calls) expect(call[0].length).toBeLessThanOrEqual(50);
    expect(apply).toHaveBeenCalledTimes(count?1:0);
    expect(changed).toHaveBeenCalledTimes(count?1:0);
  });
  it('retires both prepaid attempts after a contained 8.1s overrun and waits for fresh scheduled admission', async () => {
    const { admissionClock, fetchYouTubeStatus, youtubeTransportHealth } = await import('@tsukimi/platform');
    const { deps, claim, apply } = setup(51);
    vi.spyOn(admissionClock, 'wall').mockImplementation(() => Date.now());
    vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => Date.now() - now);
    const request = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      vi.setSystemTime(now + 8100);
      return new Response('{"items":[]}');
    }).mockImplementation(async () => new Response('{"items":[]}'));
    const observe = vi.fn<StatusFrameDependencies['fetch']>((batch, key, permit, signal) =>
      fetchYouTubeStatus(batch, key, permit, signal, request));
    deps.fetch = observe;
    const result = await runYouTubeStatusFrame(frame, 'test-key123', new AbortController().signal, deps);
    expect(result).toMatchObject({ complete: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(youtubeTransportHealth()).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    const retired = observe.mock.calls[0]![2];
    expect(retired.receipt.attempts).toBe(2); // Committed debit is unchanged.
    expect(() => retired.consume('ordinary', 'key123')).toThrow('spent');
    // A normal later frame receives its own independent admission.
    vi.setSystemTime(now + 30000);
    const next = { ...await claim(), receipt: { ...(await claim()).receipt,
      frame: frame + 1, serverNowMs: now + 30000, expiresAtMs: now + 40000 } };
    claim.mockResolvedValue(next);
    await runYouTubeStatusFrame(frame + 1, 'test-key123', new AbortController().signal, deps);
    expect(request).toHaveBeenCalledTimes(3);
    expect(observe.mock.calls.at(-1)![2]).not.toBe(retired);
    expect(youtubeTransportHealth()).toBeNull();
  });
  it('preserves the initiating client diagnostic when the final frame clock guard also fails', async () => {
    const { admissionClock, fetchYouTubeStatus, youtubeTransportHealth, assertYouTubeTransportHealthy } = await import('@tsukimi/platform');
    const { deps, apply } = setup(1);
    let wall = now, monotonic = 0;
    vi.spyOn(admissionClock, 'wall').mockImplementation(() => wall);
    vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => monotonic);
    deps.clock = admissionClock; // Same source as production, including its shared latch.
    const request = vi.fn<typeof fetch>(async () => {
      wall += 6100; monotonic += 100;
      return new Response('{"items":[]}');
    });
    deps.fetch = vi.fn<StatusFrameDependencies['fetch']>((batch, key, permit, signal) =>
      fetchYouTubeStatus(batch, key, permit, signal, request));
    const error = await runYouTubeStatusFrame(frame, 'test-key123', new AbortController().signal, deps).catch(e => e);
    expect(error).toMatchObject({ code: 'transport_unhealthy' });
    const reason = youtubeTransportHealth()!;
    expect(reason).toContain('"phase":"headers"');
    expect(JSON.parse(reason.slice(reason.indexOf('{')))).toMatchObject({
      kind: 'clock_discontinuity', phase: 'headers', wallMs: 6100, monotonicMs: 100,
      timeoutMs: 3000, serverNowMs: now, expiresAtMs: now + 10000,
    });
    expect(error.message).toContain(reason);
    expect(() => assertYouTubeTransportHealthy()).toThrow(reason);
    expect(youtubeStatusHealth()).toMatchObject({ degraded: true, alertable: true, transportUnhealthy: reason });
    expect(reason.length).toBeLessThanOrEqual(512);
    expect(reason).not.toContain('test-key123');
    expect(reason).not.toContain('00000000000');
    expect(request).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });
  it('records failed second chunks without stamping their IDs successful or retrying',async()=>{
    const {deps,fetch,apply}=setup(51);
    fetch.mockImplementationOnce(async batch=>batch.map(c=>({video:c[0],channel:c[1],start:'2026-09-22T11:59:00Z',end:null,archive:true})));
    fetch.mockRejectedValueOnce(Error('upstream timeout'));
    await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[0]![1]).toHaveLength(50);
    expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,failures:1,unobserved:1});
  });
  it('never writes a no-start observation and does not count an omitted ID as success',async()=>{
    const {deps,fetch,apply}=setup(1);
    fetch.mockResolvedValueOnce([{video:'00000000000',channel:owner,start:null,end:null,archive:false}]);
    await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
    expect(apply).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce([]);
    await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
    expect(youtubeStatusHealth()).toMatchObject({degraded:true,failures:1,transportFailures:0});
  });
  describe('persistently omitted IDs',()=>{
    const present={video:'00000000000',channel:owner,start:null,end:null,archive:false};
    const missing={...present,video:'00000000001'};
    async function fallbackFrames(count:number,ids=2) {
      const ctx=setup(ids);
      const base=(await ctx.claim()).receipt;
      // Monotonic time is controlled separately so wall-clock jumps can be tested.
      const clock={mono:0};
      ctx.deps.clock={wall:()=>Date.now(),monotonic:()=>clock.mono};
      // One fallback frame every five minutes (k), each with its own admission.
      const run=async(k:number)=>{
        const t=now+k*300_000,f=frame+k*10;
        vi.setSystemTime(t); clock.mono=k*300_000;
        ctx.claim.mockResolvedValue({receipt:{...base,mode:'fallback',frame:f,serverNowMs:t,expiresAtMs:t+10_000},serverNowMs:t});
        return runYouTubeStatusFrame(f,'test-key123',new AbortController().signal,ctx.deps);
      };
      ctx.fetch.mockResolvedValue(ids===1 ? [] : [present]);
      const results=[];
      for (let k=0;k<count;k++) results.push({result:await run(k),health:youtubeStatusHealth()});
      return {...ctx,clock,run,results};
    }
    const settledAfter=async(run:(k:number)=>Promise<unknown>,from:number)=>{
      for (let k=from;k<from+3;k++) {
        await run(k);
        expect(youtubeStatusHealth()).toMatchObject({degraded:true,settledOmissions:0});
      }
      await run(from+3);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
    };
    it('restarts qualification after a failed request for that ID',async()=>{
      const {fetch,run}=await fallbackFrames(1);
      fetch.mockRejectedValueOnce(Error('upstream timeout'));
      await run(1);
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,transportFailures:1,settledOmissions:0});
      // Minute 15 is only ten minutes of uninterrupted omission after the outage.
      await settledAfter(run,2);
    });
    it('restarts qualification after a gap in coverage such as a pause',async()=>{
      const {run}=await fallbackFrames(3);
      await settledAfter(run,7);
    });
    it('still requires fresh answers when every eligible ID is a settled omission',async()=>{
      const {clock,run}=await fallbackFrames(4,1);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      // The observer stops for ten minutes.
      vi.setSystemTime(now+3*300_000+600_000); clock.mono+=600_000;
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,maxObservationAgeMs:600_000});
      // Two missed frames are not evidence the video came back: once the
      // provider answers again the omission keeps the standing it had earned.
      await run(6);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
    });
    it('keeps a settled omission settled across a work frame whose claim failed',async()=>{
      // 2026-10-12 07:55Z: a D1 admission deadline lost one fallback frame and
      // readiness stayed degraded for the next twenty minutes.
      const {claim,run}=await fallbackFrames(4,1);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      claim.mockRejectedValueOnce(Error('Database operation exceeded 1000ms'));
      await expect(run(4)).rejects.toThrow('1000ms');
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,controlFailures:1});
      await run(5);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,failures:1,settledOmissions:1});
    });
    it('treats settled evidence with an impossible monotonic age as stale, not fresh',async()=>{
      const {clock}=await fallbackFrames(4,1);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      for (const mono of [3*300_000-1,Number.NaN,-Infinity]) {
        clock.mono=mono;
        expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,maxObservationAgeMs:null});
      }
    });
    it('re-qualifies a settled omission after a gap longer than the qualifying interval',async()=>{
      const {run}=await fallbackFrames(4,1);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      // Twenty-five minutes without any answer: the earlier evidence is too old.
      await settledAfter(run,8);
    });
    it('ages settled evidence on the monotonic clock despite a wall-clock rollback',async()=>{
      const {clock}=await fallbackFrames(4,1);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      vi.setSystemTime(now-3_600_000); // Wall clock moves back an hour...
      clock.mono+=600_000;              // ...while ten minutes pass without status work.
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,settledOmissions:1,maxObservationAgeMs:600_000});
    });
    it('never settles a returned video with a malformed embeddable flag through the real parser',async()=>{
      const { admissionClock, fetchYouTubeStatusDetailed } = await import('@tsukimi/platform');
      const {fetch,clock,run}=await fallbackFrames(0);
      vi.spyOn(admissionClock,'wall').mockImplementation(()=>Date.now());
      vi.spyOn(admissionClock,'monotonic').mockImplementation(()=>clock.mono);
      const status={privacyStatus:'public',uploadStatus:'processed'};
      const request=vi.fn(async()=>Response.json({items:[
        {id:present.video,snippet:{channelId:owner},status:{...status,embeddable:true}},
        {id:missing.video,snippet:{channelId:owner},status}, // embeddable absent
      ]}));
      fetch.mockImplementation((batch,key,permit,signal)=>fetchYouTubeStatusDetailed(batch,key,permit,signal,request));
      for (let k=0;k<5;k++) {
        await run(k);
        expect(youtubeStatusHealth()).toMatchObject({degraded:true,failures:1,settledOmissions:0,transportFailures:0});
      }
      expect(request).toHaveBeenCalledTimes(5);
    });
    it('never settles an ID whose returned data could not be judged',async()=>{
      const {fetch,run}=await fallbackFrames(0);
      fetch.mockResolvedValue({observations:[present],invalid:[missing.video],withdrawn:[],missing:[]});
      for (let k=0;k<5;k++) {
        await run(k);
        expect(youtubeStatusHealth()).toMatchObject({degraded:true,failures:1,settledOmissions:0});
      }
      // A definitive omission afterwards qualifies from scratch.
      fetch.mockResolvedValue([present]);
      await settledAfter(run,5);
    });
    it('measures the interval on the monotonic clock, not the wall clock',async()=>{
      const {deps,claim,fetch}=setup(2);
      const base=(await claim()).receipt;
      let mono=0;
      deps.clock={wall:()=>Date.now(),monotonic:()=>mono};
      fetch.mockResolvedValue([present]);
      for (const [wallOffset,monoOffset] of [[0,0],[930_000,30_000]] as const) {
        // Wall time jumps 15m30s between two fast frames 30s apart.
        const t=now+wallOffset,f=frame+wallOffset/30_000;
        vi.setSystemTime(t); mono=monoOffset;
        claim.mockResolvedValue({receipt:{...base,frame:f,serverNowMs:t,expiresAtMs:t+10_000},serverNowMs:t});
        await runYouTubeStatusFrame(f,'test-key123',new AbortController().signal,deps);
      }
      expect(youtubeStatusHealth()).toMatchObject({mode:'fast',degraded:true,settledOmissions:0});
    });
    it('stops degrading readiness only after fifteen minutes and still reports it',async()=>{
      const {log}=await import('./log');
      const {results}=await fallbackFrames(5);
      for (const {health} of results.slice(0,3)) {
        expect(health).toMatchObject({degraded:true,failures:1,unobserved:1,settledOmissions:0});
      }
      for (const {result,health} of results.slice(3)) {
        // Still a failed frame: maintenance reconciliation must not complete.
        expect(result).toMatchObject({kind:'work',complete:false});
        expect(health).toMatchObject({degraded:false,failures:1,unobserved:1,settledOmissions:1});
      }
      expect(log.warn).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('omitting'),expect.objectContaining({video:missing.video}));
    });
    it('starts over when the video is observed again',async()=>{
      const {fetch,run}=await fallbackFrames(4);
      fetch.mockResolvedValue([present,missing]);
      await run(4);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,failures:0,unobserved:0,settledOmissions:0});
      fetch.mockResolvedValue([present]);
      await run(5);
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,failures:1,settledOmissions:0});
    });
    it('keeps a newly omitted ID degraded beside a settled omission',async()=>{
      const {fetch,run}=await fallbackFrames(4);
      fetch.mockResolvedValue([]);
      await run(4);
      // The previously observed video's fresh omission is not yet settled.
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,failures:1,settledOmissions:1});
    });
    // `alertable` is what the Sentry heartbeat goes silent for. A definitive
    // omission is an answer: qualifying one keeps readiness degraded without
    // looking like an outage.
    it('does not make a qualifying definitive omission alertable',async()=>{
      const {results}=await fallbackFrames(5);
      for (const {health} of results.slice(0,3)) expect(health).toMatchObject({degraded:true,alertable:false,settledOmissions:0});
      for (const {health} of results.slice(3)) expect(health).toMatchObject({degraded:false,alertable:false,settledOmissions:1});
    });
    it('is alertable only until answers resume after one missed fallback frame',async()=>{
      const {clock,run}=await fallbackFrames(4);
      // Frame 4 never runs (a late or failed claim): every answer ages past the bound.
      vi.setSystemTime(now+3*300_000+311_000); clock.mono=3*300_000+311_000;
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,settledOmissions:1});
      // The provider is answering again and still omits it: settled, not re-qualifying.
      await run(5);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,alertable:false,settledOmissions:1});
    });
    it('still re-qualifies an omission that had not settled before a missed frame',async()=>{
      const {run}=await fallbackFrames(3);
      // Frame 3 never runs; ten minutes of omission so far do not carry over.
      await settledAfter(run,4);
    });
    it('stays alertable for a failed request and for an answer that could not be judged',async()=>{
      const {fetch,run}=await fallbackFrames(4);
      fetch.mockRejectedValueOnce(Error('upstream timeout'));
      await run(4);
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,transportFailures:1});
      fetch.mockResolvedValue({observations:[present],invalid:[missing.video],withdrawn:[],missing:[]});
      await run(5);
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,transportFailures:0});
      fetch.mockResolvedValue([present]);
      await run(6);
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:false,settledOmissions:0});
    });
    it('is alertable for an eligible ID the provider has not answered for yet',async()=>{
      const {fetch,run}=await fallbackFrames(4);
      fetch.mockRejectedValue(Error('upstream timeout'));
      await run(4); await run(5);
      // No observation and no omission evidence survive two failed requests.
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,maxObservationAgeMs:null});
    });
  });
  // A roster row whose video can no longer be shown publicly must leave the
  // live state through the existing apply path (2026-09-30 ghost live card).
  describe('withdrawn videos',()=>{
    const live='00000000000',waiting='00000000001';
    const start='2026-09-22T10:00:00Z',end='2026-09-22T11:55:00Z';
    const answer=(over:Partial<YouTubeStatusResult>={}):YouTubeStatusResult=>
      ({observations:[],invalid:[],withdrawn:[],missing:[],...over});
    /** Fallback frames every five minutes over one live and one scheduled row.
     * `claimed` can change a frame's claimed rows; `wallOffset` skews only the
     * worker wall clock, never admission (database) time or monotonic time. */
    async function frames(states:readonly (0|1)[]=[1,0]) {
      const ctx=setup(states.length);
      const base=(await ctx.claim()).receipt;
      let work=base.work.map((c,i):YouTubeStatusCandidate=>[c[0],c[1],states[i]!]);
      const clock={mono:0,wallOffset:0};
      ctx.deps.clock={wall:()=>Date.now(),monotonic:()=>clock.mono};
      const run=async(k:number,claimed?:YouTubeStatusCandidate[])=>{
        const t=now+k*300_000,f=frame+k*10;
        if (claimed) work=claimed;
        vi.setSystemTime(t+clock.wallOffset); clock.mono=k*300_000;
        ctx.claim.mockResolvedValue({receipt:{...base,work,mode:'fallback',frame:f,serverNowMs:t,expiresAtMs:t+10_000},serverNowMs:t});
        return runYouTubeStatusFrame(f,'test-key123',new AbortController().signal,ctx.deps);
      };
      return {...ctx,clock,run};
    }
    it('ends a video reported ended while not public in one frame, as an answered observation',async()=>{
      const {fetch,apply,changed,run}=await frames([1]);
      fetch.mockResolvedValue(answer({withdrawn:[{video:live,channel:owner,start,end}]}));
      expect(await run(0)).toMatchObject({kind:'work',complete:true});
      expect(apply).toHaveBeenCalledOnce();
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,withdrawn:{reason:'ended',start,end}}]);
      expect(changed).toHaveBeenCalledOnce();
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,failures:0,unobserved:0,settledOmissions:0,pendingApplications:0});
    });
    it('uses the same provider end for a scheduled row',async()=>{
      const {fetch,apply,run}=await frames([0]);
      fetch.mockResolvedValue(answer({withdrawn:[{video:live,channel:owner,start,end}]}));
      await run(0);
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,withdrawn:{reason:'ended',start,end}}]);
    });
    it('keeps an unapplied withdrawal pending',async()=>{
      const {fetch,apply,run}=await frames([1]);
      fetch.mockResolvedValue(answer({withdrawn:[{video:live,channel:owner,start,end}]}));
      apply.mockResolvedValue(0);
      expect(await run(0)).toMatchObject({complete:false});
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,pendingApplications:1});
    });
    it('ends a live row the provider has not returned for fifteen continuous minutes, from the first omission',async()=>{
      const {log}=await import('./log');
      const {fetch,apply,changed,run}=await frames();
      fetch.mockResolvedValue(answer({missing:[live,waiting]}));
      for (let k=0;k<3;k++) await run(k);
      expect(apply).not.toHaveBeenCalled();
      expect(await run(3)).toMatchObject({kind:'work',complete:false});
      expect(apply).toHaveBeenCalledOnce();
      // Only the live row: the end is the first response that omitted it.
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,
        withdrawn:{reason:'absent',end:new Date(now).toISOString()}}]);
      expect(changed).toHaveBeenCalledOnce();
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('withdrawn'),expect.objectContaining({videos:[live]}));
      // Settled-omission accounting is unchanged: still a failed frame, not degraded.
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,failures:1,settledOmissions:2,pendingApplications:0});
    });
    it('never ends a scheduled row the provider stops returning',async()=>{
      const {fetch,apply,run}=await frames([0]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      for (let k=0;k<6;k++) await run(k);
      expect(apply).not.toHaveBeenCalled();
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,failures:1,settledOmissions:1});
    });
    it('never ends a live row that is returned without an end, however long it is excluded',async()=>{
      // Unlisted while still live, another owner, or an unlisted waiting room.
      const {fetch,apply,run}=await frames();
      fetch.mockResolvedValue(answer());
      for (let k=0;k<6;k++) await run(k);
      expect(apply).not.toHaveBeenCalled();
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,failures:1,settledOmissions:2});
    });
    it('restarts the absence interval when the video is returned again',async()=>{
      const {fetch,apply,run}=await frames([1]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      await run(0); await run(1);
      fetch.mockResolvedValueOnce(answer());
      await run(2);
      for (let k=3;k<6;k++) await run(k);
      expect(apply).not.toHaveBeenCalled();
      await run(6);
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,
        withdrawn:{reason:'absent',end:new Date(now+3*300_000).toISOString()}}]);
    });
    it('restarts the absence interval after a failed request or an unjudgeable answer',async()=>{
      const {fetch,apply,run}=await frames([1]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      await run(0); await run(1);
      fetch.mockRejectedValueOnce(Error('upstream timeout'));
      await run(2);
      await run(3); await run(4);
      fetch.mockResolvedValueOnce(answer({invalid:[live]}));
      await run(5);
      for (let k=6;k<9;k++) await run(k);
      expect(apply).not.toHaveBeenCalled();
      await run(9);
      expect(apply).toHaveBeenCalledOnce();
    });
    it('counts only time spent missing while live, not a missing waiting room that then goes live',async()=>{
      const {fetch,apply,run}=await frames([0]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      for (let k=0;k<3;k++) await run(k);
      // The full poll starts the stream; the status API still omits it.
      await run(3,[[live,owner,1]]);
      await run(4); await run(5);
      expect(apply).not.toHaveBeenCalled();
      await run(6);
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,
        withdrawn:{reason:'absent',end:new Date(now+3*300_000).toISOString()}}]);
    });
    it('restarts the absence interval after a missed frame even while the omission stays settled',async()=>{
      const {fetch,apply,run}=await frames([0]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      // A waiting room the provider stops returning settles without an end.
      for (let k=0;k<4;k++) await run(k);
      await run(4,[[live,owner,1]]);
      // Frame 5 never runs. Readiness keeps the settled omission, but ending a
      // live row needs fifteen minutes of absence without a gap in coverage.
      await run(6); await run(7); await run(8);
      expect(apply).not.toHaveBeenCalled();
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      await run(9);
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,
        withdrawn:{reason:'absent',end:new Date(now+6*300_000).toISOString()}}]);
    });
    it('keeps a settled omission across a claimed status change without a gap',async()=>{
      const {fetch,run}=await frames([0]);
      // Returned but not public (an unlisted waiting room): never an absence.
      fetch.mockResolvedValue(answer());
      for (let k=0;k<4;k++) await run(k);
      await run(4,[[live,owner,1]]);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
    });
    it.each([['status',[live,owner,1]],['owner',[live,'UC'+'b'.repeat(22),0]]] as const)(
      're-qualifies a settled omission whose claimed %s changed during a gap',async(_,claimed)=>{
      const {fetch,run}=await frames([0]);
      fetch.mockResolvedValue(answer());
      for (let k=0;k<4;k++) await run(k);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,settledOmissions:1});
      // Frame 4 never runs; meanwhile the full poll changed the row. Nothing
      // vouches for the omission in between, so it qualifies again.
      await run(5,[[...claimed] as YouTubeStatusCandidate]);
      expect(youtubeStatusHealth()).toMatchObject({degraded:true,settledOmissions:0});
    });
    it('restarts the absence interval when the claimed owner changes',async()=>{
      const other='UC'+'b'.repeat(22);
      const {fetch,apply,run}=await frames([1]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      await run(0); await run(1);
      for (let k=2;k<5;k++) await run(k,[[live,other,1]]);
      expect(apply).not.toHaveBeenCalled();
      await run(5);
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:other,
        withdrawn:{reason:'absent',end:new Date(now+2*300_000).toISOString()}}]);
    });
    it('dates an absence by admission time, whatever the worker wall clock does',async()=>{
      const {fetch,apply,clock,run}=await frames([1]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      await run(0);
      clock.wallOffset=-3_600_000; // the worker wall clock steps back an hour
      for (let k=1;k<4;k++) await run(k);
      expect(apply.mock.calls[0]![1]).toEqual([{video:live,channel:owner,
        withdrawn:{reason:'absent',end:new Date(now).toISOString()}}]);
    });
    it('does not leave a rejected absence pending once the stream is answered again',async()=>{
      const {fetch,apply,run}=await frames([1]);
      fetch.mockResolvedValue(answer({missing:[live]}));
      apply.mockResolvedValue(0);
      for (let k=0;k<4;k++) await run(k);
      expect(apply).toHaveBeenCalledOnce();
      // A rejected absence is a settled omission, not pending work: readiness
      // alone does not show it (e.g. a worker running against the 0097 apply).
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,alertable:false,failures:1,
        settledOmissions:1,pendingApplications:0});
      await run(4);
      expect(apply).toHaveBeenCalledTimes(2); // re-sent while the absence persists
      // Republished while still live: nothing can complete an 'ended' target.
      fetch.mockResolvedValue(answer({observations:[{video:live,channel:owner,start,end:null,archive:false}]}));
      await run(5);
      expect(youtubeStatusHealth()).toMatchObject({degraded:false,alertable:false,failures:0,pendingApplications:0});
    });
    it('does not treat a plain observation array as proof of absence',async()=>{
      const {fetch,apply,run}=await frames([1]);
      fetch.mockResolvedValue([]);
      for (let k=0;k<6;k++) await run(k);
      expect(apply).not.toHaveBeenCalled();
    });
  });
  it('learns fallback mode from an idle frame without marking it failed',async()=>{
    const {deps,claim,fetch}=setup(1);
    claim.mockResolvedValueOnce({...await claim(),receipt:{...(await claim()).receipt,mode:'fallback',frame:null,work:[]}} as never);
    await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
    expect(fetch).not.toHaveBeenCalled();
    expect(youtubeStatusHealth()).toMatchObject({mode:'fallback',failures:0});
  });
  it('does not clear an unapplied positive transition after a later no-start observation',async()=>{
    const {deps,fetch,apply}=setup(1);
    apply.mockRejectedValueOnce(Error('COMMIT failed'));
    await expect(runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps)).rejects.toThrow('COMMIT failed');
    fetch.mockResolvedValueOnce([{video:'00000000000',channel:owner,start:null,end:null,archive:false}]);
    expect(await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps)).toMatchObject({complete:false});
    expect(youtubeStatusHealth()).toMatchObject({degraded:true,alertable:true,failures:1,pendingApplications:1,workFailureStreak:1});
    expect(apply).toHaveBeenCalledOnce();
  });
  it('leaves failed or overflowing maintenance reconciliation incomplete',async()=>{
    const {deps,claim,fetch}=setup(1);
    const receipt={...await claim(),receipt:{...(await claim()).receipt,mode:'maintenance'}};
    claim.mockResolvedValue(receipt);fetch.mockResolvedValueOnce([]);
    expect(await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,{...deps,reconcile:true})).toMatchObject({complete:false});
    claim.mockResolvedValue({...receipt,receipt:{...receipt.receipt,overflow:true}});
    expect(await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,{...deps,reconcile:true})).toMatchObject({complete:false});
  });
  it('skips a resumed expired frame without querying or dispatching',async()=>{
    const {deps,claim,fetch}=setup(1);vi.setSystemTime(now+10_000);
    await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
    expect(claim).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
  });
  it('bounds phase plus query/chunks/commit to 40 seconds for healthy scheduled starts',async()=>{
    for (const phase of [0,1,14999,29999]) {
      vi.setSystemTime(now);
      const {deps,fetch,apply}=setup(100);
      // Visibility occurred just after the preceding common frame. Independent
      // legacy work is absent from this dependency graph and cannot delay it.
      const visibleAt=now-phase;
      fetch.mockImplementation(async batch=>{vi.advanceTimersByTime(3000);return batch.map(c=>({video:c[0],channel:c[1],start:'2026-09-22T11:59:00Z',end:null,archive:true}));});
      apply.mockImplementation(async()=>{vi.advanceTimersByTime(3000);return 100;});
      await runYouTubeStatusFrame(frame,'test-key123',new AbortController().signal,deps);
      expect(Date.now()-visibleAt).toBeLessThanOrEqual(40_000);
    }
  });
});
