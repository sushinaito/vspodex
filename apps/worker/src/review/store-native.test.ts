import {expect,it,vi} from 'vitest';
import {createClaudeCorrectionContext} from './correction-dispatch';
const held=()=>{let resolve!:(v:unknown)=>void;const promise=new Promise<any>(r=>resolve=r);return{promise,resolve};};
const f=vi.hoisted(()=>({admit:vi.fn(),execute:vi.fn(),roster:vi.fn()}));
vi.mock('@tsukimi/db/d1',()=>({createD1CorrectionAdmissionStore:()=>({storage:'d1',admit:f.admit}),createD1CorrectionTools:()=>({execute:f.execute}),createD1CorrectionEvent:vi.fn(),publishD1CorrectionTwitch:vi.fn(),correctD1Classification:vi.fn(),editD1TournamentRoster:f.roster}));
vi.mock('./discovery-native',()=>({nativeDiscoveryOptions:()=>({}),createNativeDiscovery:()=>vi.fn()}));
import {createNativeReviewStore} from './store-native';
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const args={stream_id:id(1),host_revision:'a'.repeat(32),raw_name:'Guest',expected:null,value:{matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},reason:'Verified fixture evidence'};
const tuple={logicalRunId:id(10),runId:id(11),ownerId:id(12),workerId:id(13),generation:'b'.repeat(32),sourceHash:'c'.repeat(64),snapshotId:'fixture',catalogHash:'d'.repeat(64),streamId:id(1),phase:'live' as const,hostRevision:args.host_revision,deadlineMs:2000,monotonicDeadline:1000};
it('Claude native admission consumes once but cannot start a mutation after either original clock expires',async()=>{
 for(const clock of['wall','mono']){let wall=1000,mono=0;const admission=held();f.admit.mockReset().mockReturnValue(admission.promise);f.execute.mockReset().mockResolvedValue({status:'applied',changed:1});const store=createNativeReviewStore({prepare:vi.fn(),batch:vi.fn()} as any,{mode:'write'}) as any,context=createClaudeCorrectionContext(tuple,{now:()=>wall,monotonic:()=>mono});
  expect(typeof store.callClaude).toBe('function');const result=store.callClaude(context,'review_collaborator',args);await Promise.resolve();if(clock==='wall')wall=2000;else mono=1000;admission.resolve({admitted:true,policy:'durable-separate-v1'});await expect(result).rejects.toThrow('original_claude_authority_unavailable');expect(f.admit).toHaveBeenCalledTimes(1);expect(f.execute).not.toHaveBeenCalled();
 }
});

// The dispatcher's recovery check: true only when every corrections command
// table is provably empty in one read. Anything else keeps writes latched.
it('the in-flight check passes only on a well-formed empty count',async()=>{
 const {correctionsQuiescent}=await import('./store-native');
 const binding=(row:unknown,fail=false)=>{const sql:string[]=[];return {sql,binding:{prepare:(q:string)=>{sql.push(q);return {first:async()=>{if(fail)throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');return row;}};},batch:vi.fn()}};};
 const ok=binding({in_flight:0});expect(await correctionsQuiescent(ok.binding as any)).toBe(true);
 expect(ok.sql).toHaveLength(1);// Every one-row command slot, including the Twitch and admission commands.
 for(const table of['app_correction_tool','app_correction_classification','app_correction_event','app_correction_twitch','app_correction_admission'])expect(ok.sql[0]).toContain(table);expect(ok.sql[0]).not.toMatch(/\b(insert|update|delete|drop)\b/i);
 for(const row of[{in_flight:1},{in_flight:'0'},{in_flight:null},{},null,{in_flight:0,extra:1}])expect(await correctionsQuiescent(binding(row).binding as any)).toBe(false);
 await expect(correctionsQuiescent(binding(null,true).binding as any)).rejects.toThrow();
});

it('the fence probe passes only when D1 aborts an expired deadline and a foreign owner through the fence trigger', async () => {
 const {correctionsFenceHolds}=await import('./store-native');
 const FENCE='INSERT INTO app_correction_fence(deadline_ms,owner) VALUES(?1,?2)';
 const refusal=(code:string)=>Error(`D1_ERROR: ${code}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`);
 const binding=(answers:Array<()=>Promise<unknown>>)=>{const sent:any[]=[];return {sent,binding:{prepare:(q:string)=>({bind:(...v:unknown[])=>({q,v})}),batch:vi.fn(async(list:unknown[])=>{sent.push(list);return answers[sent.length-1]!();})}};};
 const deadline=async()=>{throw refusal('correction_deadline_passed');},owner=async()=>{throw refusal('correction_writer_not_owner');};
 const ok=binding([deadline,owner]);expect(await correctionsFenceHolds(ok.binding as any)).toBe(true);
 // An expired deadline, then a fresh deadline for an owner no process can hold.
 expect(ok.sent).toHaveLength(2);expect(ok.sent[0]).toEqual([{q:FENCE,v:[1,'probe']}]);
 expect(ok.sent[1]).toHaveLength(1);expect(ok.sent[1][0].q).toBe(FENCE);expect(ok.sent[1][0].v[1]).toBe('probe');
 expect(ok.sent[1][0].v[0]).toBeGreaterThan(Date.now());expect(ok.sent[1][0].v[0]).toBeLessThanOrEqual(Date.now()+30_000);
 const success=async()=>[{success:true,results:[]}],missing=async()=>{throw Error('D1_ERROR: no such table: app_correction_fence: SQLITE_ERROR');},unknown=async()=>{throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');};
 for(const answers of[[success,owner],[missing,owner],[unknown,owner],[deadline,success],[deadline,deadline],[deadline,unknown],[owner,owner]])
  expect(await correctionsFenceHolds(binding(answers).binding as any)).toBe(false);
});

// Writer ownership (rounds 3-4 of #1485). The serving process takes the corrections
// writer over only when it is released or its lease is stale, renews its lease while it
// owns it, and releases it on a clean close. Every fenced batch names its owner, so a
// batch from a replaced process rolls back once a takeover commits.
it('the writer lease: take over a released or stale lease, renew only its own, release on close', async () => {
 const {claimCorrectionsWriter,renewCorrectionsWriter,releaseCorrectionsWriter}=await import('./store-native');
 const me='0b0e0f4c-5d1a-4c2b-9a8e-7f6d5c4b3a21';
 const refusal=Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)');
 const binding=(batch:()=>Promise<unknown>,row:unknown=null)=>{const sent:any[]=[],read:string[]=[],ran:any[]=[];return {sent,read,ran,binding:{prepare:(q:string)=>({q,bind:(...v:unknown[])=>({q,v,run:async()=>{ran.push({q,v});return {success:true,results:[],meta:{changes:1}};}}),first:async()=>{read.push(q);return row;}}),batch:vi.fn(async(list:unknown[])=>{sent.push(list);return batch();})}};};
 const ok=async()=>[{success:true,results:[],meta:{changes:1}}];
 const takeover=binding(ok);
 expect(await claimCorrectionsWriter(takeover.binding as any,me)).toBe('owned');
 expect(takeover.sent[0]).toHaveLength(1);expect(takeover.sent[0][0].q).toContain('owner=?1 OR claimed_ms<');expect(takeover.sent[0][0].v).toEqual([me,300_000]);
 const unseeded=binding(async()=>{throw refusal;},null);
 expect(await claimCorrectionsWriter(unseeded.binding as any,me)).toBe('unseeded');expect(unseeded.read).toEqual(['SELECT owner FROM app_correction_writer WHERE id=1']);
 expect(await claimCorrectionsWriter(binding(async()=>{throw refusal;},{owner:'f'.repeat(8)+'-0000-4000-8000-000000000000'}).binding as any,me)).toBe('not_owner');
 // Anything else is an unknown outcome: the claim may have committed.
 await expect(claimCorrectionsWriter(binding(async()=>{throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');}).binding as any,me)).rejects.toThrow();
 await expect(claimCorrectionsWriter(binding(async()=>{throw refusal;},{nope:1}).binding as any,me)).rejects.toThrow();
 for(const bad of['','Probe','probe','x'.repeat(65)])await expect(claimCorrectionsWriter(takeover.binding as any,bad)).rejects.toThrow();
 // Renewal touches only its own lease; a refusal means the lease is gone.
 const renewed=binding(ok);expect(await renewCorrectionsWriter(renewed.binding as any,me)).toBe('owned');
 expect(renewed.sent[0][0].q).toMatch(/^UPDATE app_correction_writer SET claimed_ms=.* WHERE id=1 AND owner=\?1$/);expect(renewed.sent[0][0].v).toEqual([me]);
 expect(await renewCorrectionsWriter(binding(async()=>{throw refusal;}).binding as any,me)).toBe('not_owner');
 await expect(renewCorrectionsWriter(binding(async()=>{throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');}).binding as any,me)).rejects.toThrow();
 // Release revokes this process (durably: no claim of it can take the lease any more) and hands its lease over:
 // the owner becomes 'released' (claimed_ms 0, stale for any taker), so a late batch of this process is refused.
 // One atomic batch on the unfenced binding (a fence would refuse the batch that ends its own ownership).
 const released=binding(ok);await releaseCorrectionsWriter(released.binding as any,me);
 expect(released.ran).toEqual([]);expect(released.sent).toHaveLength(1);
 expect(released.sent[0].map((s:any)=>s.q)).toEqual([expect.stringMatching(/^INSERT INTO app_correction_writer_revoked\(owner,revoked_ms\) VALUES\(\?1,/),"UPDATE app_correction_writer SET owner='released',claimed_ms=0 WHERE id=1 AND owner=?1",expect.stringMatching(/^DELETE FROM app_correction_writer_revoked WHERE revoked_ms</)]);
 expect([released.sent[0][0].v,released.sent[0][1].v]).toEqual([[me],[me]]);
});

it('only an identity approval may carry the account the reviewer checked (expected_account)', async () => {
 const {identityRequest}=await import('./store-native');const {schemas}=await import('./contracts');
 const ID='44444444-4444-4444-8444-444444444444',account={platform_handle:'kinotake00',platform_channel_id:null};
 const approve={action:'approve' as const,reason:'r',external_streamer_id:ID,expected_account:account};
 expect(schemas.review_external_identity.parse(approve)).toEqual(approve);
 expect(identityRequest(approve as any)).toEqual(approve);
 expect(identityRequest({action:'approve',reason:'r',external_streamer_id:ID} as any)).toEqual({action:'approve',reason:'r',external_streamer_id:ID});
 expect(()=>identityRequest({action:'reject',reason:'r',external_streamer_id:ID,expected_account:account} as any)).toThrow('invalid_identity_request');
 expect(()=>schemas.review_external_identity.parse({...approve,expected_account:{platform_handle:'x'}})).toThrow();
});

it('identity create and approve may carry the stream they were checked against (expected_stream)', async () => {
 const {identityRequest}=await import('./store-native');const {schemas}=await import('./contracts');
 const ID='44444444-4444-4444-8444-444444444444',S='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',rev='c'.repeat(32);
 const value={display_name:'G',aliases:[],platform_handle:'g',platform_channel_id:null,secondary_platform:null,secondary_handle:null,secondary_channel_id:null};
 const create={action:'create' as const,reason:'r',platform:'twitch' as const,value,expected_stream:{stream_id:S,host_revision:rev}};
 expect(identityRequest(schemas.review_external_identity.parse(create) as any)).toEqual(create);
 const approve={action:'approve' as const,reason:'r',external_streamer_id:ID,expected_stream:{stream_id:S,host_revision:rev,raw_name:'Chip'}};
 expect(identityRequest(schemas.review_external_identity.parse(approve) as any)).toEqual(approve);
 expect(()=>identityRequest({...create,expected_stream:{stream_id:S,host_revision:rev,raw_name:'Chip'}} as any)).toThrow('invalid_identity_request');
 expect(()=>identityRequest({action:'reject',reason:'r',external_streamer_id:ID,expected_stream:{stream_id:S,host_revision:rev}} as any)).toThrow('invalid_identity_request');
 expect(()=>schemas.review_external_identity.parse({...approve,expected_stream:{stream_id:S,host_revision:'short'}})).toThrow();
});

it('saves a tournament roster through the D1 writer, behind the named contract, and advertises the capability', async () => {
 f.admit.mockReset().mockResolvedValue({admitted:true,policy:'durable-separate-v1'});f.roster.mockReset().mockResolvedValue({status:'applied',changed:1});
 const store=createNativeReviewStore({prepare:vi.fn(),batch:vi.fn()} as any,{mode:'write'});
 const caps=await store.call('review_capabilities',{}) as {tournament_rosters:boolean;unsupported:string[]};
 expect(caps).toMatchObject({tournament_rosters:true});
 // A roster can be deleted, so the capabilities must not say that deleting is unsupported outright (round 5).
 expect(caps.unsupported).not.toContain('deleting rows');
 expect(caps.unsupported.join(' ')).toMatch(/deleting rows other than saved tournament rosters/);
 const input={action:'upsert',tag:'ltk',team:'Camellia Crown',tier:'NEXT',reason:'LTK Season: Finale team list',aliases:['CC NEXT'],members:[{name:'空澄セナ',role:'MID'}],sources:['https://example.com/ltk']};
 expect(await store.call('review_tournament_roster',input)).toEqual({status:'applied',changed:1});
 expect(f.roster).toHaveBeenCalledWith(expect.anything(),input);
 // Extra fields, a non-https source or an upper-case tag are refused by the contract before the writer runs.
 const admitted=f.admit.mock.calls.length;
 for(const bad of[{...input,sql:'DROP TABLE app_tournament_roster'},{...input,sources:['http://example.com/ltk']},{...input,sources:['https://?q']},{...input,sources:['https://localhost/ltk']},{...input,tag:'LTK'},
   {...input,members:undefined},{...input,sources:undefined},{...input,sources:['https://team.example:bad/x']},
   // Duplicates after NFKC are refused by the contract too (round 3), not only by the writer after admission.
   {...input,members:[{name:'K',role:'TOP'},{name:'Ｋ',role:'JG'}]},{...input,aliases:['CC NEXT','ＣＣ ＮＥＸＴ']},{...input,sources:['https://example.com/a','https://example.com/a']},
   // Spacing variants are the same name to the lookup and the check (round 5), so they are duplicates too.
   {...input,members:[{name:'空澄  セナ',role:'MID'},{name:'空澄 セナ',role:'JG'}]},{...input,aliases:['CC NEXT','CC  NEXT']}])await expect(store.call('review_tournament_roster',bad)).rejects.toThrow();
 // Refused by the contract, before admission spends anything.
 expect(f.admit.mock.calls.length).toBe(admitted);
 expect(f.roster).toHaveBeenCalledTimes(1);
 // A delete needs only the key.
 await store.call('review_tournament_roster',{action:'delete',tag:'ltk',team:'Camellia Crown',tier:'NEXT',reason:'wrong team'});
 expect(f.roster).toHaveBeenCalledTimes(2);
});

// Oct 14: the instant reviewer's co-stream search reaches the Twitch provider through the same read-only contract as a
// login lookup, as three flat fields (tools/list stays under 16 KiB); the provider checks lengths and that one mode is given.
it('passes a co-stream search through the read-only Twitch lookup contract, and refuses other shapes before the provider', async () => {
 const twitchLookup=vi.fn(async()=>({status:'found'}));
 const store=createNativeReviewStore({prepare:vi.fn(),batch:vi.fn()} as any,{mode:'write',providers:{available:{twitch:true,alerts:false},twitchLookup} as any});
 const input={game:'Splatoon 3',names:['胡桃のあ','noah'],language:'ja'};
 expect(await store.call('review_twitch_lookup',input)).toEqual({status:'found'});
 expect(twitchLookup).toHaveBeenCalledWith(input);
 for(const bad of[{costreams:input},{...input,language:'fr'},{...input,names:Array(7).fill('胡桃のあ')},{...input,names:'胡桃のあ'},{...input,extra:1}])await expect(store.call('review_twitch_lookup',bad)).rejects.toThrow();
 expect(twitchLookup).toHaveBeenCalledTimes(1);
});
