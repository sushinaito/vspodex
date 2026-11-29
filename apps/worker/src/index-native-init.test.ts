import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createD1WorkerRuntime,type NativeWorkerRuntime} from './lib/d1-worker-runtime';
import {base,ok,startup,writerBatches} from './lib/d1-worker-runtime-test-fixture';

// Round 7 of the #1485 review (P3). native-init.test.ts proves nativeInitMode alone and
// d1-worker-runtime.test.ts the runtime's re-initialization guard; this proves how they
// compose. The entrypoint initializes the native runtime with nativeInitMode(cmd), and
// runServe initializes it again with writer authority. In round 6 the two disagreed: the
// first, non-writer initialization was cached and serve never claimed the writer.
//
// Each case imports the real index.ts for one command, over a real native runtime on the
// D1 fake that answers the writer lease like D1. Failure modes it catches:
// - serve initialized without writer authority: runServe's request is refused, or (without
//   the guard) answered from the cached non-writer initialization, and the lease is never claimed;
// - serve's initialization running twice: two fence proofs and two lease claims;
// - an operator command initialized with writer authority: it claims the lease.
const h=vi.hoisted(()=>{
 const ran:string[]=[],captured:unknown[]=[];
 // Every command but serve resolves at once: under test is how the entrypoint initializes
 // the runtime, not what the command then does. Argument parsers accept anything.
 const stub=(...names:string[])=>async(importOriginal:()=>Promise<object>)=>({...await importOriginal(),
  ...Object.fromEntries(names.map(name=>[name,name.startsWith('parse')?()=>{}:async()=>{ran.push(name);}]))});
 return {ran,captured,stub,native:undefined as NativeWorkerRuntime|undefined,serving:false};
});
vi.mock('./lib/worker-backend',()=>({selectWorkerBackend:()=>h.native}));
vi.mock('./lib/sentry',async importOriginal=>({...await importOriginal<object>(),initSentry:()=>{},flushSentry:async()=>{},
 captureWorkerError:(message:string,err:unknown)=>{h.captured.push({message,err});}}));
// The real runServe, marked so the runtime knows which initialization is serve's own.
vi.mock('./cli/serve',async importOriginal=>{
 const original=await importOriginal<typeof import('./cli/serve')>();
 return {...original,runServe:async(options:Parameters<typeof original.runServe>[0])=>{h.serving=true;try{return await original.runServe(options);}finally{h.serving=false;}}};
});
vi.mock('./cli/d1-soak',async importOriginal=>({...await importOriginal<object>(),prepareD1Soak:()=>({minutes:1,router:{}}),runD1Soak:async()=>{h.ran.push('runD1Soak');}}));
vi.mock('./cli/auth-identity-recover',h.stub('runAuthIdentityRecover'));
vi.mock('./cli/auth-identity-delete',h.stub('parseAuthIdentityDeleteArgs','runAuthIdentityDelete'));
vi.mock('./cli/chat-quarantine',h.stub('parseChatQuarantineArgs','runChatQuarantine'));
vi.mock('./cli/youtube-status-mode',h.stub('parseYouTubeStatusModeArgs','runYouTubeStatusMode'));
vi.mock('./cli/external-live-control',h.stub('parseExternalLiveControlArgs','runExternalLiveControl'));
vi.mock('./cli/end-and-hide-stream',h.stub('parseEndAndHideStreamArgs','runEndAndHideStream'));
vi.mock('./cli/collaborator-delete',h.stub('parseCollaboratorDeleteArgs','runCollaboratorDelete'));
vi.mock('./cli/youtube-availability',h.stub('parseYouTubeAvailabilityArgs','runYouTubeAvailability'));
vi.mock('./cli/poll',h.stub('runPoll'));
vi.mock('./lib/youtube-status',h.stub('runYouTubeStatusReconciliation'));
vi.mock('./cli/websub-renew',h.stub('runWebsubRenew'));
vi.mock('./cli/seed-vspo',h.stub('runSeedVspo'));
vi.mock('./cli/backfill-archives',h.stub('runBackfillArchives'));
vi.mock('./cli/seed-music',h.stub('runSeedMusic'));
vi.mock('./cli/sync-music-playlist',h.stub('runSyncMusicPlaylist'));
vi.mock('./cli/classify-streams',h.stub('runClassifyStreams'));
vi.mock('./cli/detect-events',h.stub('runDetectEvents'));
vi.mock('./cli/backfill-chat',h.stub('runBackfillChat'));
vi.mock('./cli/backfill-external-streams',h.stub('runBackfillExternalStreams'));
vi.mock('./cli/cleanup-phantom-collabs',h.stub('runCleanupPhantomCollabsCli'));
vi.mock('./cli/refresh-channel-playlists',h.stub('runRefreshChannelPlaylists'));
vi.mock('./cli/refresh-category-art',h.stub('runRefreshCategoryArt'));
vi.mock('./cli/prune-viewer-snapshots',h.stub('runPruneViewerSnapshots'));
vi.mock('./cli/discover-clip-channels',h.stub('runDiscoverClipChannels'));
vi.mock('./cli/poll-clips',h.stub('runPollClips'));
vi.mock('./cli/sweep-clips',h.stub('runSweepClips'));
vi.mock('./cli/backfill-clips',h.stub('runBackfillClips'));
vi.mock('./cli/backfill-clip-spans',h.stub('runBackfillClipSpans'));
vi.mock('./cli/reconcile-scheduled',h.stub('runReconcileScheduled'));
vi.mock('./cli/drain-notifications',h.stub('runDrainNotifications'));

class Exit{constructor(readonly code:number|undefined){}}
// The process handlers the entrypoint installs, removed again after each run.
const EVENTS=['SIGINT','SIGTERM','unhandledRejection','uncaughtException'],emitter:NodeJS.EventEmitter=process;
let logs:string[];
beforeEach(()=>{
 h.ran.length=0;h.captured.length=0;h.serving=false;logs=[];
 // process.exit ends evaluation of the entrypoint where the process would end.
 vi.spyOn(process,'exit').mockImplementation(((code?:number)=>{throw new Exit(code);}) as never);
 for(const level of['log','info','warn','error'] as const)vi.spyOn(console,level).mockImplementation((...a:unknown[])=>{logs.push(a.map(String).join(' '));});
});
afterEach(()=>{vi.restoreAllMocks();process.exitCode=undefined;});

/** Run the entrypoint for one command over a fresh native runtime with reviewer writes on. */
async function entrypoint(cmd:string|undefined,options:{claim?:()=>Promise<unknown>;rejectFirst?:boolean}={}){
 const d1=startup(options.claim??(async()=>[ok([]),ok([]),ok([])]));
 const runtime=createD1WorkerRuntime(d1.binding,{...base,reviewWrites:'on'});
 const inits:Array<{mode:{identityRecovery?:boolean;correctionsWriter?:boolean}|undefined;serve:boolean}>=[];
 let writerStatus:ReturnType<NativeWorkerRuntime['correctionsWriterStatus']>|undefined;
 const listeners=Object.fromEntries(EVENTS.map(e=>[e,new Set(emitter.listeners(e))]));
 const added=(e:string)=>emitter.listeners(e).filter(l=>!listeners[e]!.has(l)) as Array<(...args:unknown[])=>void>;
 const initialize=runtime.initialize;
 runtime.initialize=(signal,mode)=>{
  inits.push({mode,serve:h.serving});
  const first=initialize(signal,mode);
  // A startup check after the claim (identity readiness) fails on the entrypoint's own initialization.
  const done=options.rejectFirst&&inits.length===1?first.then(()=>{throw Error('identity seed not ready');}):first;
  const settled=()=>{
   writerStatus=runtime.correctionsWriterStatus();
   // runServe would go on to start the daemon: stop it the way SIGTERM does, through the
   // entrypoint's own handler, once its initialization has returned.
   if(inits.at(-1)?.serve)for(const handler of added('SIGTERM'))handler();
  };
  void done.then(settled,settled);
  return done;
 };
 // Delivery is enabled: auth-identity-recover refuses to start without it.
 Object.assign(runtime,{authSync:{}});
 h.native=runtime;
 const argv=process.argv;process.argv=[argv[0]!,argv[1]!,...cmd===undefined?[]:[cmd]];
 let exit:number|undefined|null=null;
 vi.resetModules();
 try{await import('./index');}
 catch(e){if(!(e instanceof Exit))throw e;exit=e.code;}
 finally{process.argv=argv;for(const e of EVENTS)for(const l of added(e))emitter.removeListener(e,l);}
 const lease=d1.batches.flat().filter((st:{sql:string})=>/app_correction_(writer|fence)/.test(st.sql));
 return {d1,runtime,inits,writerStatus,exit,lease};
}

it('serve initializes once with writer authority and claims the writer exactly once',async()=>{
 const r=await entrypoint('serve');
 expect(h.captured).toEqual([]);
 expect(r.exit).toBeNull(); // the daemon role returns rather than exits
 expect(logs).toContain("Command 'serve' completed.");
 // The entrypoint's initialization and runServe's own, both with writer authority.
 expect(r.inits).toEqual([{mode:{identityRecovery:false,correctionsWriter:true},serve:false},{mode:{correctionsWriter:true},serve:true}]);
 // One initialization: one fence proof (deadline, then owner) and one lease takeover.
 expect(r.d1.batches.filter(list=>list[0]?.sql.includes('app_correction_fence'))).toHaveLength(2);
 const claims=r.d1.batches.filter(list=>list[0]?.sql.startsWith('UPDATE app_correction_writer')&&list[0].sql.includes('claimed_ms<'));
 expect(claims).toHaveLength(1);
 expect(writerBatches(r.d1)).toHaveLength(1); // no renewal or second claim
 expect(r.writerStatus).toMatchObject({latched:false,latch:null});
 // The entrypoint's teardown hands the lease back on a clean close, as the owner that claimed it.
 expect(r.d1.runs).toEqual([{sql:"UPDATE app_correction_writer SET owner='released',claimed_ms=0 WHERE id=1 AND owner=?1",v:[claims[0][0].v[0]]}]);
},15_000);

// Round 4 of the #1497 review: the entrypoint, not runServe, makes the first writer initialization. A claim whose
// outcome is unknown, then a failing startup check, ends in the entrypoint's failure path: it must still release.
it('a serve startup that fails after an unknown claim still releases the writer before exiting',async()=>{
 const r=await entrypoint('serve',{claim:async()=>{throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');},rejectFirst:true});
 expect(r.exit).toBe(1);
 expect(r.writerStatus).toMatchObject({latched:true,latch:{reason:'owner_unverified'}});
 const claims=r.d1.batches.filter(list=>list[0]?.sql.startsWith('UPDATE app_correction_writer')&&list[0].sql.includes('claimed_ms<'));
 expect(claims).toHaveLength(1);
 expect(r.d1.runs).toEqual([{sql:"UPDATE app_correction_writer SET owner='released',claimed_ms=0 WHERE id=1 AND owner=?1",v:[claims[0][0].v[0]]}]);
},15_000);
it('every operator command initializes without writer authority and never touches the lease',async()=>{
 // The entrypoint's own command list, from its usage message.
 const usage=await entrypoint(undefined);
 expect(usage.exit).toBe(2);
 const commands=logs.find(line=>line.startsWith('Commands: '))!.slice('Commands: '.length).split(', ');
 expect(commands).toEqual(expect.arrayContaining(['serve','poll','auth-identity-recover','auth-identity-delete','collaborator-delete','d1-soak']));
 expect(usage.inits).toEqual([]);
 const operators=commands.filter(cmd=>cmd!=='serve');
 for(const cmd of operators){
  h.ran.length=0;h.captured.length=0;logs.length=0;
  const r=await entrypoint(cmd);
  expect(h.captured,cmd).toEqual([]);
  expect(r.exit,cmd).toBe(cmd==='poll'?null:0); // the other daemon role returns rather than exits
  expect(h.ran,cmd).toHaveLength(1);
  expect(logs,cmd).toContain(`Command '${cmd}' completed.`);
  const identityRecovery=cmd==='auth-identity-recover'||cmd==='auth-identity-delete';
  expect(r.inits,cmd).toEqual([{mode:{identityRecovery,correctionsWriter:false},serve:false}]);
  expect(r.writerStatus,cmd).toMatchObject({latched:true,latch:{reason:'not_writer'}});
  expect(r.lease,cmd).toEqual([]); // no fence proof, claim or renewal
  expect(r.d1.runs,cmd).toEqual([]); // and nothing to release
 }
 expect(operators.length).toBeGreaterThan(25);
},30_000); // 31 fresh imports of the entrypoint: CI runs without --testTimeout, and the default 5 s is too tight on a loaded machine
