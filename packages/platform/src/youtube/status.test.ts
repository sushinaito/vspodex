import { describe, expect, it, vi } from 'vitest';
import { fetchYouTubeStatus, fetchYouTubeStatusDetailed } from './status';
import { YouTubeClient } from './client';
import { admissionStartedAt, YouTubeDispatchAuthorization } from './admission';
import { readYouTubeJson } from './body';
const video='abcdefghijk', channel='UC'+'a'.repeat(22), key='test-key123';
function permit(attempts=1) { const start=admissionStartedAt();return new YouTubeDispatchAuthorization({
  legacy:false,bucket:'ordinary',keySuffix:'key123',attempts,serverNowMs:Date.now(),expiresAtMs:Date.now()+5000,
  day:'2026-09-22',chargedDays:['2026-09-22'],
},start); }
const item=(over:any={})=>({id:video,snippet:{channelId:channel},status:{privacyStatus:'public',embeddable:true,uploadStatus:'processed'},
  liveStreamingDetails:{actualStartTime:'2026-09-22T00:00:00Z'},...over});
describe('narrow YouTube status and dispatch',()=>{
  it('uses only narrow identity/lifecycle fields and consumes its prepaid permit exactly once',async()=>{
    const request=vi.fn(async(_input: string | URL | Request, _init?: RequestInit)=>Response.json({items:[item()]}));
    const authorization=permit();
    const result=await fetchYouTubeStatus([[video,channel,0]],key,authorization,new AbortController().signal,request);
    expect(result).toEqual([{video,channel,start:'2026-09-22T00:00:00Z',end:null,archive:true}]);
    const url=new URL(String(request.mock.calls[0]![0]));
    expect(url.searchParams.get('fields')).not.toMatch(/title|description|concurrentViewers|thumbnail/);
    await expect(fetchYouTubeStatus([[video,channel,0]],key,authorization,new AbortController().signal,request)).rejects.toThrow('spent');
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([
    item({snippet:{channelId:'wrong'}}),item({status:{privacyStatus:'private',embeddable:true}}),
    item({liveStreamingDetails:{actualStartTime:'bad'}}),
    item({liveStreamingDetails:{actualStartTime:'2026-09-22T00:00:00Z',actualEndTime:'2026-09-21T23:59:00Z'}}),
  ])('rejects invalid owner, privacy or lifecycle evidence',async value=>{
    expect(await fetchYouTubeStatus([[video,channel,0]],key,permit(),new AbortController().signal,
      async()=>Response.json({items:[value]}))).toEqual([]);
  });
  describe('detailed classification',()=>{
    const other='bcdefghijkl';
    const detailed=(items:unknown[],candidates:readonly [string,string,0|1][]=[[video,channel,0]])=>
      fetchYouTubeStatusDetailed(candidates,key,permit(),new AbortController().signal,async()=>Response.json({items}));
    it.each([
      ['not returned',[]],
      ['another owner',[item({snippet:{channelId:'UC'+'b'.repeat(22)}})]],
      ['private',[item({status:{privacyStatus:'private',embeddable:true}})]],
      ['not embeddable',[item({status:{privacyStatus:'public',embeddable:false}})]],
      ['failed upload',[item({status:{privacyStatus:'public',embeddable:true,uploadStatus:'deleted'}})]],
    ])('treats %s as a definitive negative answer',async(_label,items)=>{
      expect(await detailed(items)).toEqual({observations:[],invalid:[],withdrawn:[],missing:items.length ? [] : [video]});
    });
    it.each<[string,unknown]>([
      ['an invalid start',item({liveStreamingDetails:{actualStartTime:'invalid-time'}})],
      ['an end before its start',item({liveStreamingDetails:{actualStartTime:'2026-09-22T00:00:00Z',actualEndTime:'2026-09-21T23:59:00Z'}})],
      ['missing identity fields',{id:video}],
      ['a missing embeddable flag',item({status:{privacyStatus:'public',uploadStatus:'processed'}})],
      ...[null,'true',1].map((value):[string,unknown]=>[`embeddable ${JSON.stringify(value)}`,
        item({status:{privacyStatus:'public',embeddable:value,uploadStatus:'processed'}})]),
      ['an empty privacy status',item({status:{privacyStatus:'',embeddable:true}})],
      ['an unknown privacy status',item({status:{privacyStatus:'members',embeddable:true}})],
      ['an empty owner',item({snippet:{channelId:''}})],
      ['a malformed owner',item({snippet:{channelId:'not-a-channel'}})],
    ])('reports a returned video with %s as invalid, not omitted',async(_label,value)=>{
      expect(await detailed([value])).toEqual({observations:[],invalid:[video],withdrawn:[],missing:[]});
    });
    it('lets one well-formed exclusion decide despite another malformed field',async()=>{
      expect(await detailed([item({status:{privacyStatus:'private'}})])).toEqual({observations:[],invalid:[],withdrawn:[],missing:[]});
      expect(await detailed([item({snippet:{channelId:'UC'+'b'.repeat(22)},status:{privacyStatus:''}})]))
        .toEqual({observations:[],invalid:[],withdrawn:[],missing:[]});
    });
    it.each([
      ['an unrequested ID',[item({id:'zzzzzzzzzzz'})]],
      ['a duplicate',[item({id:other}),item({id:other})]],
      ['an item without an ID',[{snippet:{channelId:channel}}]],
    ])('makes every unobserved ID unjudgeable after %s',async(_label,items)=>{
      const result=await detailed(items as unknown[],[[video,channel,0],[other,channel,0]]);
      expect(result.invalid).toContain(video);
      // An anomalous response proves nothing about absence either.
      expect(result.missing).toEqual([]);
    });
    it('keeps the plain observation list unchanged',async()=>{
      const result=await detailed([item(),item({id:other,status:{privacyStatus:'private',embeddable:true}})],
        [[video,channel,0],[other,channel,0]]);
      expect(result).toEqual({observations:[{video,channel,start:'2026-09-22T00:00:00Z',end:null,archive:true}],invalid:[],
        withdrawn:[],missing:[]});
    });
    // An ended broadcast the site must not surface publicly still carries a
    // definitive provider end: report it apart from public observations.
    const ended={actualStartTime:'2026-09-22T00:00:00Z',actualEndTime:'2026-09-22T02:00:00Z'};
    it.each([
      ['unlisted',{privacyStatus:'unlisted',embeddable:true,uploadStatus:'processed'}],
      ['private',{privacyStatus:'private',embeddable:true,uploadStatus:'processed'}],
      ['not embeddable',{privacyStatus:'public',embeddable:false,uploadStatus:'processed'}],
      ['a deleted upload',{privacyStatus:'public',embeddable:true,uploadStatus:'deleted'}],
      ['unlisted with a malformed embeddable flag',{privacyStatus:'unlisted',uploadStatus:'processed'}],
    ])('reports an ended %s video of the expected owner as withdrawn',async(_label,status)=>{
      expect(await detailed([item({status,liveStreamingDetails:ended})],[[video,channel,1]])).toEqual({observations:[],invalid:[],
        withdrawn:[{video,channel,start:ended.actualStartTime,end:ended.actualEndTime}],missing:[]});
      // Never a public observation: the plain list stays public-only.
      expect(await fetchYouTubeStatus([[video,channel,1]],key,permit(),new AbortController().signal,
        async()=>Response.json({items:[item({status,liveStreamingDetails:ended})]}))).toEqual([]);
    });
    it.each<[string,unknown]>([
      ['still live while unlisted',item({status:{privacyStatus:'unlisted',embeddable:true},liveStreamingDetails:{actualStartTime:ended.actualStartTime}})],
      ['an unlisted waiting room',item({status:{privacyStatus:'unlisted',embeddable:true},liveStreamingDetails:{}})],
      ['ended on another owner',item({snippet:{channelId:'UC'+'b'.repeat(22)},status:{privacyStatus:'unlisted',embeddable:true},liveStreamingDetails:ended})],
      ['ended with a malformed owner',item({snippet:{channelId:'bad'},status:{privacyStatus:'unlisted',embeddable:true},liveStreamingDetails:ended})],
      ['an end before its start',item({status:{privacyStatus:'unlisted',embeddable:true},
        liveStreamingDetails:{actualStartTime:ended.actualEndTime,actualEndTime:ended.actualStartTime}})],
      ['an end without a start',item({status:{privacyStatus:'unlisted',embeddable:true},liveStreamingDetails:{actualEndTime:ended.actualEndTime}})],
      ['a malformed end',item({status:{privacyStatus:'unlisted',embeddable:true},liveStreamingDetails:{...ended,actualEndTime:'soon'}})],
    ])('keeps a non-public video %s a definitive negative, neither withdrawn nor missing',async(_label,value)=>{
      expect(await detailed([value],[[video,channel,1]])).toEqual({observations:[],invalid:[],withdrawn:[],missing:[]});
    });
    it('lists only IDs the response did not return at all as missing',async()=>{
      const third='cdefghijklm';
      const result=await detailed([item({id:other,status:{privacyStatus:'unlisted',embeddable:true}})],
        [[video,channel,1],[other,channel,1],[third,channel,0]]);
      expect(result).toEqual({observations:[],invalid:[],withdrawn:[],missing:[video,third]});
    });
  });
  it('keeps a valid no-start observation distinct from a missing ID',async()=>{
    expect(await fetchYouTubeStatus([[video,channel,0]],key,permit(),new AbortController().signal,
      async()=>Response.json({items:[item({liveStreamingDetails:{}})]}))).toEqual([{video,channel,start:null,end:null,archive:true}]);
    expect(await fetchYouTubeStatus([[video,channel,0]],key,permit(),new AbortController().signal,
      async()=>Response.json({items:[]}))).toEqual([]);
  });
  it('fails closed without admission and retains a failed-attempt debit',async()=>{
    const fetch=vi.fn(async()=>new Response('',{status:503})), success=vi.fn();
    const client=new YouTubeClient({apiKeys:[key],requireAdmission:true,fetch,onQuotaSpent:success});
    const url=client.buildUrl('/videos',{id:video});
    await expect(client.callJson(url,'videos.list')).rejects.toThrow('not configured');
    expect(fetch).not.toHaveBeenCalled();
    const p=permit();
    await expect(client.callJson(url,'videos.list',undefined,p)).rejects.toThrow('503');
    await expect(client.callJson(url,'videos.list',undefined,p)).rejects.toThrow('spent');
    expect(fetch).toHaveBeenCalledTimes(1);expect(success).not.toHaveBeenCalled();
  });
  it('cancels a stalled body and rejects oversized JSON',async()=>{
    const controller=new AbortController();
    const cancel=vi.fn();
    const task=readYouTubeJson(new Response(new ReadableStream({cancel})),controller.signal);
    controller.abort(new Error('body deadline'));
    await expect(task).rejects.toThrow('body deadline');expect(cancel).toHaveBeenCalled();
    await expect(readYouTubeJson(Response.json({large:'x'.repeat(30)}),new AbortController().signal,10)).rejects.toThrow('byte limit');
  });
});
