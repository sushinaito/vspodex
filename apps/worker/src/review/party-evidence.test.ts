import {expect,it,vi} from 'vitest';
import {createDiscoveryService, explicitPartyEvidence, type Bundle, type PeerEvidence} from './discovery';

// Failure modes: shared event alone is not a team; future/old POVs, opponents,
// incomplete titles, missing context and stale observations must stay leads.
const now=Date.parse('2026-09-28T09:44:45Z');
const host:Bundle['host']={id:'uruha',videoId:'ISCwhS9xuhE',title:'【APEX】ぺ',aliases:['一ノ瀬うるは','うるは','uruha'],
  start:'2026-09-28T09:37:16Z',startKind:'actual',end:null,status:'live',observedAt:'2026-09-28T09:44:00Z'};
const peer:PeerEvidence={streamId:'lisa',videoId:'3RMbGzKaCi4',platform:'youtube',
  title:'【APEX】おいフルパ　ブロークンムーンが来る/うるは先輩、釈迦さん【ぶいすぽっ！/英リサ】',
  titleTruncated:false,rawName:'釈迦',sameSession:true,start:'2026-09-28T09:37:13Z',end:null,status:'live',
  observedAt:'2026-09-28T09:44:00Z',titleObservedAt:'2026-09-28T09:44:00Z',identityUnambiguous:true,
  hostAliasUnambiguous:[true,true,true]};
it('recognizes the explicit Lisa party list without requiring SHAKA playback',()=>{
  expect(explicitPartyEvidence(peer,host,now)).toMatchObject({assessment:'explicit_peer_party_list',peer_stream_id:'lisa',
    host_name:'うるは',guest_name:'釈迦',quote:peer.title});
});
it('accepts a bounded comma-delimited with list and preserves its source quote',()=>{
  const p={...peer,title:'Apex w/ Uruha, SHAKA',rawName:'SHAKA'};
  expect(explicitPartyEvidence(p,host,now)?.quote).toBe(p.title);
});
it.each([undefined,[],[true],[true,false,true]])('rejects a conflicting or unverified matched host token: %j',hostAliasUnambiguous=>{
  expect(explicitPartyEvidence({...peer,hostAliasUnambiguous},host,now)).toBeNull();
});
it('checks the host alias actually matched in the clause, preserving unrelated conflicts',()=>{
  expect(explicitPartyEvidence({...peer,hostAliasUnambiguous:[false,true,false]},host,now)?.host_name).toBe('うるは');
  expect(explicitPartyEvidence({...peer,title:'Apex w/ uruha, 釈迦',hostAliasUnambiguous:[true,true,false]},host,now)).toBeNull();
});
it.each([
  {sameSession:false},{sameSession:undefined},{titleTruncated:true},{status:'scheduled'},
  {start:'2026-09-27T09:37:13Z'},{start:null},{end:'2026-09-28T09:36:00Z'},
  {observedAt:'2026-09-28T09:20:00Z'}, {observedAt:'invalid'},
  {title:'【APEX】うるは先輩、釈迦さん'},
  {title:'【APEX】フルパ/うるは先輩 vs 釈迦さん'},
  {title:'【APEX】大会 w/うるは先輩、釈迦さん'},
  {title:'【APEX】フルパ募集/うるは先輩、釈迦さん'},
  {title:'【APEX】観戦 w/うるは先輩、釈迦さん'},
  {title:'【APEX】フルパ/うるは先輩、釈迦さんの切り抜き'},
  {title:'【APEX】フルパ/うるは先輩、釈迦さんと戦う'},
  {title:'【APEX】フルパ/別の人、釈迦さん'},
  {title:'【APEX】フルパ/うるは先輩、別の人'},
  {rawName:'うるは'}, {platform:undefined},
])('retains generic uncertainty for unsafe or incomplete peer context %j',patch=>{
  expect(explicitPartyEvidence({...peer,...patch},host,now)).toBeNull();
});
it('requires actual fresh host overlap, not scheduled compatibility or a future observation',()=>{
  for(const patch of [{startKind:'scheduled' as const},{status:'scheduled'},
    {observedAt:'2026-09-28T09:00:00Z'},{observedAt:'2026-09-29T09:00:00Z'},
    {start:'2026-09-28T10:00:00Z'}]) expect(explicitPartyEvidence(peer,{...host,...patch},now)).toBeNull();
});
it('returns actionable party evidence even without an external broadcast, with zero provider calls',async()=>{
  const read=vi.fn(async()=>({host,candidates:[],suspects:[{id:'shaka',name:'SHAKA',youtube:null,peer:[peer]}],truncated:false,observedAt:host.observedAt!}));
  const request=vi.fn(), reserve=vi.fn(async()=>true);
  const result=await createDiscoveryService({read,reserve,request,identities:async()=>[],now:()=>now})({stream_id:host.id});
  expect(result.leads[0].party_evidence).toHaveLength(1);
  expect(result.leads[0].party_evidence[0].assessment).toBe('explicit_peer_party_list');
  expect(request).not.toHaveBeenCalled();expect(reserve.mock.calls).toEqual([['lookup']]);
  expect(result.complete).toBe(false); // A reviewer still owns the conditional correction.
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
});

// Round-one failures: row clocks do not prove title freshness; approved names
// can still collide; cache hits must age the original evidence without a read.
it.each([{titleObservedAt:undefined},{titleObservedAt:'2026-09-28T09:20:00Z'},
  {titleObservedAt:'2026-09-29T09:44:00Z'}, {identityUnambiguous:false},{identityUnambiguous:undefined}])(
  'requires fresh metadata provenance and a unique normalized identity %j',patch=>{
    expect(explicitPartyEvidence({...peer,...patch},host,now)).toBeNull();
  });
it('ages party assessments on a cache hit while preserving ordinary leads and lookup quota',async()=>{
  let clock=now;
  const oldPeer={...peer,titleObservedAt:'2026-09-28T09:35:00Z'};
  const read=vi.fn(async()=>({host,candidates:[],suspects:[{id:'shaka',name:'SHAKA',youtube:null,peer:[oldPeer]}],truncated:false,observedAt:host.observedAt!}));
  const reserve=vi.fn(async()=>true);
  const service=createDiscoveryService({read,reserve,identities:async()=>[],now:()=>clock});
  const first=await service({stream_id:host.id});
  expect(first.leads[0].party_evidence).toHaveLength(1);
  clock+=9*60_000;
  const reused=await service({stream_id:host.id});
  expect(reused.reused).toBe(true);expect(reused.leads).toHaveLength(1);
  expect(reused.leads[0].party_evidence).toEqual([]);
  expect(first.leads[0].party_evidence).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(1);expect(reserve).toHaveBeenCalledTimes(1);
});
