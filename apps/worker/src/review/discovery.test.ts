import {expect,it,vi} from 'vitest';
import {createDiscoveryService,mention,withinDiscoveryWindow,type Bundle,type DiscoveryDependencies} from './discovery';
const time=Date.parse('2026-09-20T12:00:00Z');
const identity={id:'00000000-0000-4000-8000-000000000001',name:'Uruca',youtube:'UC'+'u'.repeat(22)};
const video={id:'IpCsZW4mZLo',channelId:identity.youtube,title:'VALORANT w/ねこたつ',description:'',start:new Date(time).toISOString(),end:null,status:'upcoming',public:true,observedAt:new Date(time).toISOString()};
function bundle():Bundle{return {host:{id:'host',videoId:'tLLo84EbSHE',title:'VALORANT w/owo',aliases:['猫汰つな','tsuna','つな'],start:video.start,end:null,status:'scheduled'},
  candidates:[{identity,video,platform:'youtube',peer:[{videoId:'P0u3aYTKwbs',title:'VALORANT w/ちゅな うるかさん',observedAt:video.observedAt}]}],suspects:[],truncated:false,observedAt:video.observedAt};}
function fixture(data=bundle(),request?:DiscoveryDependencies['request']){
  let now=time;const read=vi.fn(async()=>data),reserve=vi.fn(async()=>true);
  const discover=createDiscoveryService({read,reserve,request,identities:async()=>[identity],now:()=>now});
  return {discover,read,reserve,advance:()=>{now+=600001;}};
}
it('returns the real alias-gap peer evidence without inventing an alias or writing links',async()=>{
  const f=fixture();const r=await f.discover({stream_id:'host'});
  expect(r.candidates[0]).toMatchObject({external_streamer_id:identity.id,matched_alias:null,source_field:'peer_title',assessment:'peer_mention_requires_independent_verification'});
  expect(r.usage).toEqual({search_attempts:0,ordinary_attempts:0});expect(r.complete).toBe(false);
  expect(f.reserve.mock.calls).toEqual([['lookup']]);
});
it('coalesces identical calls and caches positive and negative results until expiry',async()=>{
  const data=bundle();data.candidates=[];const f=fixture(data);
  const [a,b]=await Promise.all([f.discover({stream_id:'host'}),f.discover({stream_id:'host'})]);
  expect(a).toEqual(b);expect(f.read).toHaveBeenCalledTimes(1);
  expect((await f.discover({stream_id:'host'})).reused).toBe(true);
  f.advance();await f.discover({stream_id:'host'});expect(f.read).toHaveBeenCalledTimes(2);
});
it('matches spaced Japanese names and ASCII boundaries without matching Coleman',()=>{
  expect(mention('夜乃 くろむ @YanoKuromu',['夜乃くろむ'])).toBe('夜乃くろむ');
  expect(mention('w/ Tsuna and friends',['tsuna'])).toBe('tsuna');
  expect(mention('Music by Coleman',['ema'])).toBeNull();
  expect(mention('channel_tsuna123',['tsuna'])).toBeNull();
});
it('rejects wrong-date broadcasts, unknown timing and private candidates',async()=>{
  const d=bundle();expect(withinDiscoveryWindow(d.host,{...video,start:'2026-09-15T12:00:00Z'})).toBe(false);
  expect(withinDiscoveryWindow(d.host,{...video,start:null})).toBe(false);
  d.candidates[0]!.video={...video,public:false};expect((await fixture(d).discover({stream_id:'host'})).candidates).toEqual([]);
});
it('hydrates cached IDs once, preserves peer evidence, and discards missing/private videos',async()=>{
  const request=vi.fn(async(_endpoint:string)=>({items:[]}));const f=fixture(bundle(),request);
  const r=await f.discover({stream_id:'host',mode:'verify'});
  expect(request).toHaveBeenCalledTimes(1);expect(request.mock.calls[0]![0]).toBe('videos');
  expect(r.candidates).toEqual([]);expect(r.usage.ordinary_attempts).toBe(1);
});
it('bounds no-suspect searches to two pages and hydrates description evidence with real timing',async()=>{
  const d=bundle();d.candidates=[];
  const request=vi.fn(async(endpoint:string)=>endpoint==='search'?{items:[{id:{videoId:video.id},snippet:{channelId:identity.youtube}}],nextPageToken:'ignored'}:
    {items:[{id:video.id,snippet:{channelId:identity.youtube,title:'Fishing party',description:'コラボ\n猫汰つな',liveBroadcastContent:'live'},liveStreamingDetails:{actualStartTime:video.start},status:{privacyStatus:'public'}}]});
  const f=fixture(d,request);const r=await f.discover({stream_id:'host',mode:'search'});
  expect(request.mock.calls.map(x=>x[0])).toEqual(['search','search','videos']);
  expect(r.candidates[0].source_field).toBe('description');expect(r.usage).toEqual({search_attempts:2,ordinary_attempts:1});
  expect(r.limitations.join(' ')).toContain('truncated');
});
it('stops on provider or budget failure without retrying, and keeps negative outcomes cached',async()=>{
  const d=bundle();d.candidates=[];const request=vi.fn(async()=>{throw Error('secret provider error');});
  const f=fixture(d,request);const r=await f.discover({stream_id:'host',mode:'search'});
  expect(r.provider).toBe('incomplete');expect(r.usage.search_attempts).toBe(1);
  expect(JSON.stringify(r)).not.toContain('secret');await f.discover({stream_id:'host',mode:'search'});expect(request).toHaveBeenCalledTimes(1);
  const denied=createDiscoveryService({read:f.read,identities:async()=>[],reserve:async()=>false,request});
  expect((await denied({stream_id:'host'})).status).toBe('lookup_budget_exhausted');expect(f.read).toHaveBeenCalledTimes(1);
});
it('uses known-channel uploads rather than broad search and caps two suspects to four reads',async()=>{
  const d=bundle();d.candidates=[];d.suspects=[identity,{...identity,id:'other',youtube:'UC'+'v'.repeat(22)}];
  const request=vi.fn(async(endpoint:string)=>endpoint==='channels'?{items:d.suspects.map(x=>({id:x.youtube,contentDetails:{relatedPlaylists:{uploads:'UU'+x.youtube!.slice(2)}}}))}:
    endpoint==='playlistItems'?{items:[{contentDetails:{videoId:video.id}}]}:{items:[]});
  const f=fixture(d,request);const r=await f.discover({stream_id:'host',mode:'search',suspects:d.suspects.map(x=>x.id)});
  expect(request.mock.calls.map(x=>x[0])).toEqual(['channels','playlistItems','playlistItems','videos']);
  expect(r.usage).toEqual({search_attempts:0,ordinary_attempts:4});
});
it('records candidate-count truncation even when the response fits the byte cap',async()=>{
  const d=bundle();d.candidates=Array.from({length:9},(_,i)=>({...d.candidates[0]!,identity:{...identity,id:String(i)}}));
  const r=await fixture(d).discover({stream_id:'host'});expect(r.candidates).toHaveLength(8);expect(r.coverage.cache_truncated).toBe(true);
});
it('bounds rich Unicode responses and records truncation',async()=>{
  const d=bundle();d.host.aliases=['猫汰つな'];d.candidates=Array.from({length:12},(_,i)=>({identity:{...identity,id:String(i)},video:{...video,title:'猫汰つな '+ 'あ'.repeat(510)},platform:'youtube'}));
  const r=await fixture(d).discover({stream_id:'host'});expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(8192);expect(r.candidates.length).toBeLessThan(8);expect(r.coverage.cache_truncated).toBe(true);
});

it.each(['missing','private','edited'])('searches after verify invalidates %s cached evidence',async(invalid)=>{
  const d=bundle();d.candidates[0]!.peer=[];d.candidates[0]!.video={...video,title:'w/猫汰つな'};
  const other={...identity,id:'other',youtube:'UC'+'v'.repeat(22)},otherVideo='newVideo123';
  const request=vi.fn(async(endpoint:string,params:Record<string,string>)=>{
    if(endpoint==='search')return {items:[{id:{videoId:otherVideo},snippet:{channelId:other.youtube}}]};
    const fresh=params.id===otherVideo;
    return {items:!fresh&&invalid==='missing'?[]:[{id:fresh?otherVideo:video.id,
      snippet:{channelId:fresh?other.youtube:identity.youtube,title:!fresh&&invalid==='edited'?'Solo fishing':'w/猫汰つな'},
      liveStreamingDetails:{actualStartTime:video.start},status:{privacyStatus:!fresh&&invalid==='private'?'private':'public'}}]};
  });
  const discover=createDiscoveryService({read:async()=>d,reserve:async()=>true,request,now:()=>time,
    identities:async()=>[identity,other]});
  expect((await discover({stream_id:'host',mode:'verify'})).candidates).toEqual([]);
  const result=await discover({stream_id:'host',mode:'search'});
  expect(request.mock.calls.map(x=>x[0])).toEqual(['videos','videos','search','search','videos']);
  expect(result.candidates.map((c:any)=>c.external_streamer_id)).toEqual(['other']);
  expect(result.usage).toEqual({search_attempts:2,ordinary_attempts:2});
});
it.each([
  'a'.repeat(600)+'\n猫汰つな\nNext line',
  'a'.repeat(600)+' 猫汰つな '+ 'b'.repeat(600),
  'a'.repeat(600)+' 夜乃　くろむ '+ 'b'.repeat(600),
  'a'.repeat(600)+' Ｔｓｕｎａ '+ 'b'.repeat(600),
  'a'.repeat(600)+' ガール '+ 'b'.repeat(600),
])('quotes the original normalized mention even after a long prefix: %#',async(description)=>{
  const d=bundle();d.host.aliases=['猫汰つな','夜乃くろむ','tsuna','ガール'];d.candidates[0]!.peer=[];
  const request=vi.fn(async()=>({items:[{id:video.id,snippet:{channelId:identity.youtube,title:'Party',description},
    liveStreamingDetails:{actualStartTime:video.start},status:{privacyStatus:'public'}}]}));
  const result=await fixture(d,request).discover({stream_id:'host',mode:'verify'}),c=result.candidates[0];
  expect(c.source_field).toBe('description');expect(c.matched_text).toBeTruthy();
  expect(description).toContain(c.matched_text);expect(c.quote).toContain(c.matched_text);
  expect(mention(c.quote,d.host.aliases)).toBe(c.matched_alias);
  expect(c.quote.length).toBeLessThanOrEqual(450);expect(c.quote_truncated).toBe(true);
});
it.each([
  {offset:89,kind:'actual',expected:'nearby_without_actual_overlap'},
  {offset:60,kind:'actual',expected:'nearby_without_actual_overlap'},
  {offset:30,kind:'actual',expected:'actual_intervals_overlap'},
  {offset:30,kind:'scheduled',expected:'scheduled_time_compatible'},
] as const)('distinguishes $expected from candidate retrieval',async({offset,kind,expected})=>{
  const d=bundle();d.host.startKind=kind;d.host.end=kind==='actual'?new Date(time+3600000).toISOString():null;
  d.candidates[0]!.video={...video,title:'w/猫汰つな',startKind:kind,start:new Date(time+offset*60000).toISOString(),end:kind==='actual'?new Date(time+7200000).toISOString():null};
  const c=(await fixture(d).discover({stream_id:'host'})).candidates[0];
  expect(c.temporal_assessment).toBe(expected);expect(c.assessment).toBe('mention_requires_participation_verification');
});
it('does not treat unknown excerpt edges as proven ASCII name boundaries',async()=>{
  const d=bundle();d.candidates[0]!.peer=[];
  d.candidates[0]!.video={...video,title:'Party',description:'tsuna123 and Coleman then tsuna',descriptionEdges:{leftClipped:true,rightClipped:true}};
  expect((await fixture(d).discover({stream_id:'host'})).candidates).toEqual([]);
});
it.each([
  {description:'Tsuna and friends',leftClipped:false,rightClipped:true,found:true},
  {description:'Tsuna and friends',leftClipped:true,rightClipped:false,found:false},
  {description:'w/ Tsuna',leftClipped:true,rightClipped:false,found:true},
  {description:'w/ Tsuna',leftClipped:false,rightClipped:true,found:false},
])('checks only the clipped source edge: %#',async({description,leftClipped,rightClipped,found})=>{
  const d=bundle();d.candidates[0]!.peer=[];
  d.candidates[0]!.video={...video,title:'Party',description,descriptionEdges:{leftClipped,rightClipped}};
  const result=await fixture(d).discover({stream_id:'host'});
  expect(result.candidates).toHaveLength(found?1:0);
});
it.each([
  {description:'Tsuna '+ 'a'.repeat(5000),found:true},
  {description:'a'.repeat(4994)+' Tsuna123',found:false},
])('preserves provider start provenance but rejects a truncated token at the 5000-unit cutoff: %#',async({description,found})=>{
  const d=bundle();d.candidates[0]!.peer=[];
  const request=vi.fn(async()=>({items:[{id:video.id,snippet:{channelId:identity.youtube,title:'Party',description},
    liveStreamingDetails:{actualStartTime:video.start},status:{privacyStatus:'public'}}]}));
  const result=await fixture(d,request).discover({stream_id:'host',mode:'verify'});
  expect(result.candidates).toHaveLength(found?1:0);
  if(found)expect(result.candidates[0].quote_truncated).toBe(true);
});
it('an unknown YouTube reservation reaches the dispatcher as unknown instead of an incomplete result',async()=>{
  // The reservation is a fenced D1 write that may still commit; ordinary provider failures stay "incomplete".
  const d=bundle();d.candidates=[];const request=vi.fn(async()=>{throw Error('provider down');});
  const reserve=vi.fn(async(kind:string)=>{if(kind==='lookup')return true;throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');});
  const discover=createDiscoveryService({read:async()=>d,reserve:reserve as never,request,identities:async()=>[],now:()=>time});
  await expect(discover({stream_id:'host',mode:'search'})).rejects.toThrow('reservation_unknown');
  expect(request).not.toHaveBeenCalled();
});
