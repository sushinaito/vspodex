import {afterEach,expect,it,vi} from 'vitest';
import {createD1WorkerRuntime} from './d1-worker-runtime';
import {base,ok,startup,writerBatches} from './d1-worker-runtime-test-fixture';
import {createClaudeReviewRuntime} from '../review/claude-review-runtime';
import {createClaudeReplayStartup} from '../review/claude-review-replay-startup';
import {createClaudeCurrentStartup} from '../review/claude-review-current-startup';

vi.mock('../review/claude-review-runtime',()=>({createClaudeReviewRuntime:vi.fn((options:any)=>({wake:async()=>{},tick:async()=>{},status:()=>({enabled:options.environment.CLAUDE_REVIEW_ENABLED==='on',pending:0}),close:vi.fn(async()=>{})}))}));
vi.mock('../review/claude-review-replay-startup',()=>({createClaudeReplayStartup:vi.fn((options:any)=>({start:async()=>{},status:()=>({enabled:options.environment.CLAUDE_REVIEW_REPLAY_ENABLED==='on',processNonce:options.processNonce,pending:0}),close:vi.fn(async()=>{})}))}));
vi.mock('../review/claude-review-current-startup',()=>({createClaudeCurrentStartup:vi.fn((options:any)=>({start:async()=>{},status:()=>({enabled:true,processNonce:options.processNonce,pending:0}),close:vi.fn(async()=>{})}))}));
const build={commit:'1'.repeat(40),dirty:false},sourceRoot='/trusted/source',tokenEnv={CLAUDE_REVIEW_ENABLED:'off'};
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const correction={stream_id:id(1),host_revision:'a'.repeat(32),raw_name:'Guest',expected:null,value:{matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},reason:'Verified original evidence'};
const deferred=()=>{let resolve!:(v:any)=>void;const promise=new Promise<any>(r=>resolve=r);return{promise,resolve};};
function fake() {
 const prepared:unknown[]=[],batches:any[]=[],held=deferred();
 // An aggregate without GROUP BY returns one row even when the ledger is empty.
 const readRows=(sql:string)=>sql.includes('SUM(micros)') && sql.startsWith('SELECT') ? [{used:0}] : [];
 const statement=(sql:string):any=>({sql,bind(){return statement(sql);},all:async()=>ok(readRows(sql)),run:async()=>ok([]),first:async()=>null,raw:async()=>[]});
 const binding={prepare:(sql:string)=>{prepared.push(sql);return statement(sql);},batch:vi.fn((list:any[])=>{batches.push(list);const at=list[0]?.sql.includes('app_correction_begin')?1:0;if(list[at]?.sql.includes('app_correction_admission'))return Promise.resolve(list.map((_:unknown,i:number)=>i===at+1?ok([{admission:JSON.stringify({admitted:true,policy:'durable-separate-v1'})}]):ok([])));return held.promise;})};
 return{binding:binding as never,prepared,batches,held};
}
afterEach(()=>{vi.useRealTimers();vi.mocked(createClaudeReviewRuntime).mockClear();vi.mocked(createClaudeReplayStartup).mockClear();vi.mocked(createClaudeCurrentStartup).mockClear();});

it('caches one current-native incarnation and never constructs ordinary/replay after its failure or terminal selection',()=>{
 const f=fake(),runtime=createD1WorkerRuntime(f.binding,{...base,reviewWrites:'on'}),env={CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on',CLAUDE_REVIEW_ENABLED:'on'};
 const auditSink=vi.fn(),current=runtime.claudeCurrentAcceptance(env,build,sourceRoot,auditSink);expect(runtime.claudeCurrentAcceptance(env,build,'/changed',vi.fn())).toBe(current);expect(createClaudeCurrentStartup).toHaveBeenCalledTimes(1);expect(vi.mocked(createClaudeCurrentStartup).mock.calls[0]![0].auditSink).toBe(auditSink);expect(auditSink).not.toHaveBeenCalled();expect(runtime.claudeCurrentAcceptanceStatus()).toMatchObject({enabled:true,pending:0,processNonce:expect.stringMatching(/^[0-9a-f-]{36}$/)});
 expect(()=>runtime.claudeReviewer(env,build,sourceRoot)).toThrow();expect(()=>runtime.claudeReplay({...env,CLAUDE_REVIEW_REPLAY_ENABLED:'on'},build,sourceRoot)).toThrow();expect(createClaudeReviewRuntime).not.toHaveBeenCalled();expect(createClaudeReplayStartup).not.toHaveBeenCalled();expect(f.batches).toEqual([]);
 const second=createD1WorkerRuntime(fake().binding,base),error=Error('Unavailable shipped source');vi.mocked(createClaudeCurrentStartup).mockImplementationOnce(()=>{throw error;});expect(()=>second.claudeCurrentAcceptance(env,build,sourceRoot)).toThrow(error);expect(()=>second.claudeCurrentAcceptance(env,build,sourceRoot)).toThrow(error);expect(second.claudeCurrentAcceptanceStatus()).toMatchObject({state:'unavailable',pending:0,processNonce:expect.stringMatching(/^[0-9a-f-]{36}$/)});expect(()=>second.claudeReviewer(env,build,sourceRoot)).toThrow();
});

it('caches one replay incarnation and refuses ordinary construction even after replay startup failure',()=>{
 const f=fake(),runtime=createD1WorkerRuntime(f.binding,base),env={CLAUDE_REVIEW_REPLAY_ENABLED:'on',CLAUDE_REVIEW_ENABLED:'on'};
 const replay=runtime.claudeReplay(env,build,sourceRoot);expect(runtime.claudeReplay(env,build,'/changed')).toBe(replay);expect(createClaudeReplayStartup).toHaveBeenCalledTimes(1);
 expect(runtime.claudeReplayStatus()).toMatchObject({enabled:true,processNonce:expect.stringMatching(/^[0-9a-f-]{36}$/),pending:0});expect(()=>runtime.claudeReviewer(env,build,sourceRoot)).toThrow('Claude replay owns this process');expect(createClaudeReviewRuntime).not.toHaveBeenCalled();expect(f.batches).toEqual([]);
 const second=createD1WorkerRuntime(fake().binding,base),error=Error('synthetic source unavailable');vi.mocked(createClaudeReplayStartup).mockImplementationOnce(()=>{throw error;});
 expect(()=>second.claudeReplay(env,build,sourceRoot)).toThrow(error);expect(()=>second.claudeReplay(env,build,sourceRoot)).toThrow(error);expect(second.claudeReplayStatus()).toMatchObject({state:'unavailable',pending:0,processNonce:expect.stringMatching(/^[0-9a-f-]{36}$/)});expect(()=>second.claudeReviewer(env,build,sourceRoot)).toThrow('Claude replay owns this process');
});

it('native construction and private OFF reviewer factory perform no database I/O or duplicate construction',async()=>{
 const f=fake(),runtime=createD1WorkerRuntime(f.binding,base);expect(f.prepared).toEqual([]);expect(f.batches).toEqual([]);expect(runtime.corrections.storage).toBe('d1');expect(typeof runtime.corrections.whenIdle).toBe('function');expect(runtime.corrections.status()).toMatchObject({pending:0,busy:false,inhibited:false});
 const reviewer=runtime.claudeReviewer(tokenEnv,build,'/nonexistent/off/source');expect(runtime.claudeReviewer(tokenEnv,build,'/nonexistent/off/source')).toBe(reviewer);expect(createClaudeReviewRuntime).toHaveBeenCalledTimes(1);expect(f.prepared).toEqual([]);expect(f.batches).toEqual([]);await runtime.close();expect(vi.mocked(reviewer.close)).not.toHaveBeenCalled();
});

it('binds captured import identity and original write flag to the exact same correction dispatcher',async()=>{
 const f=fake(),options={...base,reviewWrites:'on'},runtime=createD1WorkerRuntime(f.binding,options);options.snapshotId='changed';options.catalogHash='0'.repeat(64);options.reviewWrites='off';
 runtime.claudeReviewer(tokenEnv,build,sourceRoot);const selected=vi.mocked(createClaudeReviewRuntime).mock.calls.at(-1)![0];expect(selected.binding).toBe(f.binding);expect(selected.identity).toEqual({snapshotId:base.snapshotId,catalogHash:base.catalogHash});expect(selected.reviewWrites).toBe('on');expect(selected.corrections).toBe(runtime.corrections);expect(selected.sourceRoot).toBe(sourceRoot);expect(selected.build).toEqual(build);expect(selected.environment).toEqual(tokenEnv);expect(f.batches).toEqual([]);await runtime.close();
});

it('retains failed private factory startup instead of silently retrying a changed configuration',async()=>{
 const f=fake(),runtime=createD1WorkerRuntime(f.binding,base),failure=Error('Source unavailable');vi.mocked(createClaudeReviewRuntime).mockImplementationOnce(()=>{throw failure;});expect(()=>runtime.claudeReviewer(tokenEnv,build,sourceRoot)).toThrow(failure);expect(()=>runtime.claudeReviewer({...tokenEnv,CLAUDE_REVIEW_ENABLED:'on'},build,'/changed')).toThrow(failure);expect(createClaudeReviewRuntime).toHaveBeenCalledTimes(1);expect(f.prepared).toEqual([]);await runtime.close();
});

it('genuine native correction batch remains owned after public timeout and inhibits shared admission/close',async()=>{
 vi.useFakeTimers();const f=fake(),runtime=createD1WorkerRuntime(f.binding,{...base,reviewWrites:'on'}),outcome=runtime.corrections.call('review_collaborator',correction).then(()=>null,e=>e);
 await vi.advanceTimersByTimeAsync(3001);expect(f.batches).toHaveLength(2);expect(runtime.corrections.status().busy).toBe(true);await expect(runtime.corrections.call('review_snapshot',{stream_id:id(1)})).rejects.toThrow('writer_busy; defer');expect(f.batches).toHaveLength(2);
 await vi.advanceTimersByTimeAsync(55001);expect(await outcome).toMatchObject({message:'writer_unknown; verify current state'});expect(runtime.corrections.status()).toMatchObject({busy:true,inhibited:true,pending:1});await expect(runtime.corrections.call('review_capabilities',{})).rejects.toThrow('writer_busy; defer');expect(f.batches).toHaveLength(2);
 f.held.resolve([ok([]),ok([]),ok([])]);await Promise.resolve();await Promise.resolve();expect(runtime.corrections.status()).toMatchObject({busy:false,inhibited:true,pending:0});await expect(runtime.corrections.call('review_collaborator',correction)).rejects.toThrow('writer_unknown; verify current state');await expect(runtime.close()).rejects.toThrow('correction_dispatch_unknown');expect(f.batches).toHaveLength(2);
});

it('builds the instant reviewer on the shared corrections lane and the bounded D1 reader, never alongside v0', async () => {
 const f=fake(),runtime=createD1WorkerRuntime(f.binding,{...base,reviewWrites:'on'});
 const claude=vi.fn();
 const reviewer=runtime.instantReviewer({claude,startedAtMs:Date.now()});
 expect(reviewer.status()).toMatchObject({enabled:true,closed:false,spentUsdToday:0});
 // An empty candidate list makes no Claude call and reads D1 through the runtime binding.
 expect(await reviewer.runNow()).toMatchObject({reviewed:0,skipped:0,failed:0});
 expect(reviewer.status()).toMatchObject({spendLoaded:true,spentUsdToday:0});
 expect(f.prepared.some(sql=>String(sql).includes('/* candidates */'))).toBe(true);
 expect(claude).not.toHaveBeenCalled();
 await reviewer.close();
 // The same process never runs both reviewers.
 const other=createD1WorkerRuntime(fake().binding,{...base,reviewWrites:'on'});
 other.claudeReviewer({...tokenEnv,CLAUDE_REVIEW_ENABLED:'on'},build,sourceRoot);
 expect(()=>other.instantReviewer({claude,startedAtMs:Date.now()})).toThrow(/owns this process/);
});

it('the instant reviewer holds its streams while the shared corrections writer is latched (Oct 12: no review spent on refused writes)',async()=>{
 const s=startup(async()=>[ok([]),ok([]),ok([])]),prepare=(s.binding as any).prepare;
 const candidate={id:id(1),status:'live',platform:'youtube',platform_video_id:'v1',channel_id:id(2),host:'Host',title:'APEX w/ guest',actual_start_at:new Date().toISOString(),scheduled_start_at:null,created_at:new Date().toISOString()};
 (s.binding as any).prepare=(sql:string)=>sql.includes('/* candidates */')?{bind:()=>({all:async()=>ok([candidate])})}:prepare(sql);
 const runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(); // an operator command: the writer stays latched (not_writer)
 const claude=vi.fn(),reviewer=runtime.instantReviewer({claude,startedAtMs:Date.now()});
 expect(await reviewer.runNow()).toMatchObject({reviewed:0});
 expect(claude).not.toHaveBeenCalled();
 expect(reviewer.status()).toMatchObject({writerHeld:true});
 await reviewer.close();await runtime.close();
});

it('reports the corrections writer for /monitor, including a stalled operation', () => {
 const runtime=createD1WorkerRuntime(fake().binding,{...base,reviewWrites:'on'});
 expect(runtime.correctionsWriterStatus()).toEqual({latched:false,latch:null,busy:false,stalled:null});
});

// Writer ownership (rounds 3-4 of #1485): Render runs the old and new worker side by
// side during a deploy. The serving process takes the corrections writer over only when
// the lease is released or stale (never from a healthy owner), renews it every minute
// and releases it on a clean close. Every fenced batch names its owner, so the replaced
// process's batches roll back once a takeover commits. Operator commands never claim.
it('the serving process takes over a released or stale writer lease at startup, with its own fence owner',async()=>{
 const s=startup(async()=>[ok([]),ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(undefined,{correctionsWriter:true});
 const claim=s.batches.find(list=>list[0]?.sql.startsWith('UPDATE app_correction_writer'));expect(claim).toBeDefined();
 expect(claim[0].sql).toContain('owner=?1 OR claimed_ms<');
 const owner=claim[0].v[0];expect(owner).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
 expect(claim).toHaveLength(2);expect(claim.at(-1).sql).toBe('INSERT INTO app_correction_fence(deadline_ms,owner) VALUES(?1,?2)');expect(claim.at(-1).v[1]).toBe(owner);
 expect(runtime.correctionsWriterStatus()).toMatchObject({latched:false,latch:null});
 await runtime.close();
});
it('a healthy owner keeps the writer: a new process never forces a takeover and waits latched',async()=>{
 const s=startup(async()=>{throw Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)');},{owner:'1c1f104d-6e2b-4d3c-8b9f-80e7d6c5b4a3'}),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(undefined,{correctionsWriter:true});
 expect(writerBatches(s).every(sql=>sql.includes('claimed_ms<'))).toBe(true);
 expect(runtime.correctionsWriterStatus()).toMatchObject({latched:true,latch:{reason:'not_owner'}});
});
it('the owner renews its lease every minute and releases it on a clean close',async()=>{
 vi.useFakeTimers();
 const s=startup(async()=>[ok([]),ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(undefined,{correctionsWriter:true});
 const renewals=()=>writerBatches(s).filter(sql=>/SET claimed_ms=CAST.* WHERE id=1 AND owner=\?1$/.test(sql)).length;
 expect(renewals()).toBe(0);await vi.advanceTimersByTimeAsync(60_000);expect(renewals()).toBe(1);await vi.advanceTimersByTimeAsync(60_000);expect(renewals()).toBe(2);
 await runtime.close();expect(s.runs.at(-1)).toMatchObject({sql:"UPDATE app_correction_writer SET owner='released',claimed_ms=0 WHERE id=1 AND owner=?1"});
 await vi.advanceTimersByTimeAsync(120_000);expect(renewals()).toBe(2);
});
// Deploy hand-over (Oct 13): the old process releases at once on SIGTERM; the new one takes over at its next tick.
it('on shutdown the serving process releases its lease at once, renewals stop, and close stays clean',async()=>{
 vi.useFakeTimers();
 const s=startup(async()=>[ok([]),ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(undefined,{correctionsWriter:true});
 const {CORRECTION_WRITER_RELEASE_SQL:release}=await import('@tsukimi/db/d1/correction-deadline');
 await runtime.relinquishCorrectionsWriter();
 expect(s.runs.filter(r=>r.sql===release)).toHaveLength(1);
 const renewals=()=>writerBatches(s).filter(sql=>/SET claimed_ms=CAST.* WHERE id=1 AND owner=\?1$/.test(sql)).length;
 await vi.advanceTimersByTimeAsync(120_000);expect(renewals()).toBe(0);
 await expect(runtime.corrections.call('review_snapshot',{stream_id:id(1)})).rejects.toThrow('writer_unavailable');
 await expect(runtime.close()).resolves.toBeUndefined();
 expect(s.runs.filter(r=>r.sql===release)).toHaveLength(1); // released once
});
it('a recovery check that begins its claim after shutdown started never claims (round 2 of #1497)',async()=>{
 vi.useFakeTimers();
 let gate:Promise<void>|undefined,open!:()=>void;
 const s=startup(async()=>{throw Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)');},{owner:'1c1f104d-6e2b-4d3c-8b9f-80e7d6c5b4a3',fenceGate:()=>gate??Promise.resolve()});
 const runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(undefined,{correctionsWriter:true});
 const claims=()=>writerBatches(s).filter(sql=>sql.includes('claimed_ms<')).length,before=claims();
 // The next tick's recovery check stops at its fence proof...
 gate=new Promise<void>(r=>{open=r;});
 await vi.advanceTimersByTimeAsync(60_000);
 // ...shutdown begins, then the proof completes: the check must not go on to claim the lease.
 const relinquished=runtime.relinquishCorrectionsWriter();open();
 await vi.advanceTimersByTimeAsync(6000);await relinquished;
 expect(claims()).toBe(before);
});
// Round 5 of the #1497 review: a release that failed is reported, so serve can warn that the lease goes stale.
it('relinquish reports whether the lease was handed over',async()=>{
 const ok3=async()=>[ok([]),ok([]),ok([])];
 const good=startup(ok3),released=createD1WorkerRuntime(good.binding,{...base,reviewWrites:'on'});
 await released.initialize(undefined,{correctionsWriter:true});
 expect(await released.relinquishCorrectionsWriter()).toBe(true);
 const bad=startup(ok3,{runFails:true}),failed=createD1WorkerRuntime(bad.binding,{...base,reviewWrites:'on'});
 await failed.initialize(undefined,{correctionsWriter:true});
 // Reported once, here, for every caller (serve's shutdown and startup paths, the entrypoint's failure path).
 const {log}=await import('./log');const warn=vi.spyOn(log,'warn').mockImplementation(()=>{});
 expect(await failed.relinquishCorrectionsWriter()).toBe(false);expect(await failed.relinquishCorrectionsWriter()).toBe(false);
 expect(warn.mock.calls.filter(([message])=>message==='corrections: writer release failed; the lease goes stale instead')).toHaveLength(1);
});
it('a relinquish before the writer is claimed is not remembered: a later one after the claim releases',async()=>{
 const s=startup(async()=>[ok([]),ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 expect(await runtime.relinquishCorrectionsWriter()).toBe(true);expect(s.runs).toEqual([]);
 await runtime.initialize(undefined,{correctionsWriter:true});
 expect(await runtime.relinquishCorrectionsWriter()).toBe(true);
 expect(s.runs.map(r=>r.sql)).toEqual(["UPDATE app_correction_writer SET owner='released',claimed_ms=0 WHERE id=1 AND owner=?1"]);
});
it('an operator command has no lease to release on shutdown',async()=>{
 const s=startup(async()=>[ok([]),ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize();
 expect(await runtime.relinquishCorrectionsWriter()).toBe(true);expect(s.runs).toEqual([]); // nothing to hand over
 await expect(runtime.close()).resolves.toBeUndefined();
});
it('a new process that found a live lease at startup takes over at its first minute tick once the old one released',async()=>{
 vi.useFakeTimers();
 let held=true;
 const s=startup(async()=>{if(held)throw Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)');return [ok([]),ok([]),ok([])];},{owner:'1c1f104d-6e2b-4d3c-8b9f-80e7d6c5b4a3'});
 const runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize(undefined,{correctionsWriter:true});
 expect(runtime.correctionsWriterStatus()).toMatchObject({latched:true,latch:{reason:'not_owner'}});
 held=false; // the old process released on SIGTERM
 await vi.advanceTimersByTimeAsync(60_000);
 expect(runtime.correctionsWriterStatus()).toMatchObject({latched:false,latch:null});
});
it('an operator command never claims the writer, and its corrections writes stay latched',async()=>{
 const s=startup(async()=>[ok([]),ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize();
 expect(writerBatches(s)).toEqual([]);
 expect(runtime.correctionsWriterStatus()).toMatchObject({latched:true,latch:{reason:'not_writer'}});
 // Report-only and closed modes have nothing to claim or latch.
 const off=startup(async()=>[ok([]),ok([]),ok([])]),closed=createD1WorkerRuntime(off.binding,base);await closed.initialize(undefined,{correctionsWriter:true});
 expect(off.batches).toEqual([]);expect(closed.correctionsWriterStatus()).toMatchObject({latched:false});
});
it.each([['closed',{}],['report-only',{reviewWrites:'report-only' as const}]])('a %s process fences no corrections batch: it owns no writer, so D1 would refuse its own reads',async(_name,mode)=>{
 const f=fake(),runtime=createD1WorkerRuntime(f.binding,{...base,...mode});
 await runtime.corrections.call('review_capabilities',{}).catch(()=>{});
 expect(f.batches.length).toBeGreaterThan(0);
 expect(f.batches.flat().filter((statement:{sql:string})=>statement.sql.includes('app_correction_fence'))).toEqual([]);
});
it('a refused or unknown claim, or an unproven fence, keeps writes latched with a fixed reason',async()=>{
 const cases:Array<[ReturnType<typeof startup>,string]>=[];
 {const s=startup(async()=>{throw Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)');},{owner:null});cases.push([s,'writer_unseeded']);}
 {const s=startup(async()=>{throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');});cases.push([s,'owner_unverified']);}
 {const s=startup(async()=>[ok([]),ok([]),ok([])],{fence:false});cases.push([s,'fence_unverified']);}
 for(const [s,reason]of cases){
  const runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});await runtime.initialize(undefined,{correctionsWriter:true});
  expect(runtime.correctionsWriterStatus()).toMatchObject({latched:true,latch:{reason}});
  if(reason==='fence_unverified')expect(writerBatches(s)).toEqual([]);
 }
});

// Round 6 of the #1485 review.
it('a runtime initialized once cannot be re-initialized with different writer authority',async()=>{
 const s=startup(async()=>[ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize();
 await expect(runtime.initialize(undefined,{correctionsWriter:true})).rejects.toThrow('Native runtime initialized with different writer authority');
 await runtime.initialize(undefined,{});
 expect(writerBatches(s)).toEqual([]);
});
it('an operator command with reviewer writes on completes and closes cleanly; its idle not_writer latch is not a failure',async()=>{
 const s=startup(async()=>[ok([]),ok([])]),runtime=createD1WorkerRuntime(s.binding,{...base,reviewWrites:'on'});
 await runtime.initialize();
 expect(runtime.correctionsWriterStatus()).toMatchObject({latched:true,latch:{reason:'not_writer'}});
 await expect(runtime.close()).resolves.toBeUndefined();
 expect(s.runs).toEqual([]); // nothing to release
});
