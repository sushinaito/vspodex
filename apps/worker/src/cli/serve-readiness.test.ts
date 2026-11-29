import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChatReconcileState } from '../lib/chat/runner';
const mocks = vi.hoisted(() => ({
  handler: null as null | ((req: IncomingMessage, res: ServerResponse) => Promise<void>),
  chat: vi.fn(), poll: vi.fn(), snapshot: vi.fn(), db:vi.fn(), databaseStatus:vi.fn(), youtubeStatus:vi.fn(),
  watchdog: null as null | { onDeferralChange?(deferring: boolean, snapshot: unknown): void; databaseReachable?: unknown },
  heartbeat: null as null | { snapshot(): { ok: boolean; dataReady: boolean; statusReady: boolean } },
  periodic: [] as { label: string; enabled?: () => boolean }[],
  nativeMcpConfig:vi.fn(),nativeReviewers:null as any,listenError:null as null|Error,
}));
vi.mock('node:http', () => ({ default: { createServer: (handler: typeof mocks.handler) => {
  mocks.handler = handler;
  let failed: ((error: Error) => void) | undefined;
  return { on: vi.fn(), once: vi.fn((event: string, handler: (error: Error) => void) => { if (event === 'error') failed = handler; }), removeListener: vi.fn(),
    listen: (_port: number, _host: string, ready: () => void) => mocks.listenError ? failed?.(mocks.listenError) : ready(),
    close: (closed: () => void) => closed() };
} } }));
vi.mock('./poll', () => ({ runPoll: mocks.poll, WORST_CASE_TICK_MS: 135_000,
  pollConfiguration:()=>({batch:8,tickMs:30000,concurrency:3,leasesEnabled:false,nominalPollsPerMinute:16}) }));
vi.mock('../lib/db',()=>({db:mocks.db,workerDatabaseStatus:mocks.databaseStatus}));
vi.mock('../lib/youtube-status',()=>({youtubeStatusHealth:mocks.youtubeStatus}));
vi.mock('../lib/poll-heartbeat', () => ({ startPollHeartbeat: (options: typeof mocks.heartbeat) => { mocks.heartbeat = options; return vi.fn(); } }));
vi.mock('../lib/chat/runner', () => ({ runChatReconcileLoop: mocks.chat }));
vi.mock('./sweep-clips', () => ({ runSweepClips: vi.fn() }));
vi.mock('./poll-clips', () => ({ runPollClips: vi.fn() }));
vi.mock('./refresh-channel-playlists', () => ({ runRefreshChannelPlaylists: vi.fn() }));
vi.mock('./refresh-category-art', () => ({ runRefreshCategoryArt: vi.fn() }));
vi.mock('./websub-renew', () => ({ runWebsubRenew: vi.fn(), websubRenewalStatus: () => ({ state: 'degraded', reason: 'hub_circuit_open', attempted: 3 }) }));
vi.mock('../lib/clip/push-drain', () => ({ drainClipPushes: vi.fn() }));
vi.mock('../lib/discord-notify', () => ({ drainNotifications: vi.fn() }));
vi.mock('../lib/durable-schedule', () => ({ tickDailyJob: vi.fn() }));
vi.mock('../lib/run-periodic', () => ({ runPeriodic: (_run: unknown, options: { label: string; enabled?: () => boolean }) => {
  mocks.periodic.push(options); return vi.fn(); } }));
vi.mock('../lib/poll-monitor', () => ({
  createPollMonitor: () => ({ snapshot: mocks.snapshot }),
  createPollWatchdog: (options: typeof mocks.watchdog) => { mocks.watchdog = options; return vi.fn(); },
  WATCHDOG_MAX_DEFERRAL_MS: 1_800_000,
}));
vi.mock('../lib/log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
// A minimal native composition: the full one is exercised on local D1 by
// scripts/d1-migration/worker-root.test.mjs.
vi.mock('../lib/d1-worker-runtime', () => ({ assertNativeWorkerRuntime: vi.fn() }));
vi.mock('../lib/youtube-quota-runtime', () => ({ installWorkerYouTubeQuotaRuntime: vi.fn() }));
vi.mock('../review/mcp-runtime-config',()=>({createNativeMcpIntegration:mocks.nativeMcpConfig}));
vi.mock('../review/postgres-runtime',async importOriginal=>{
  const original=await importOriginal<typeof import('../review/postgres-runtime')>();
  return {...original,createPostgresReviewerRuntime:(...args:Parameters<typeof original.createPostgresReviewerRuntime>)=>mocks.nativeReviewers??original.createPostgresReviewerRuntime(...args)};
});
import { runServe } from './serve';
import { log } from '../lib/log';
import type { NativeWorkerRuntime } from '../lib/d1-worker-runtime';

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.periodic.length = 0;
  mocks.nativeReviewers=null;mocks.nativeMcpConfig.mockReturnValue({status:'off'});
  vi.stubEnv('ENABLE_CHAT_INGEST', 'true');
  vi.stubEnv('REVIEW_MCP_CADENCE',undefined);
  vi.stubEnv('CLAUDE_REVIEW_ENABLED',undefined);
  mocks.poll.mockReturnValue(new Promise(() => {}));
  mocks.chat.mockReturnValue(new Promise(() => {}));
  mocks.snapshot.mockReturnValue({ ok: true, staleAfterMs: 240_000, lastSuccessfulTickAtMs: null, successfulTickAgeMs: null });
  mocks.databaseStatus.mockReturnValue({schemaCompatible:true,requestedStatementTimeoutMs:60000,effectiveStartupStatementTimeoutMs:120000});
  mocks.youtubeStatus.mockReturnValue({mode:'fallback',degraded:false,transportUnhealthy:null});
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function probe(path: string) {
  const writeHead = vi.fn();
  const end = vi.fn();
  await mocks.handler!({ method: 'GET', url: path, headers: { host: 'localhost' } } as IncomingMessage,
    { writeHead, end } as unknown as ServerResponse);
  return { status: writeHead.mock.calls[0]![0], body: JSON.parse(end.mock.calls[0]![0]) };
}

describe('worker liveness versus readiness', () => {
  it('native Claude v0 uses one shared dispatcher, one bounded ticker and drains before the interim writer',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('CLAUDE_REVIEW_ENABLED','on');vi.stubEnv('GROK_CORRECTIONS_TOKEN','t'.repeat(32));
    const order:string[]=[],claude={wake:vi.fn(async()=>{}),tick:vi.fn(async()=>{}),status:()=>({enabled:true,pending:0,inhibited:false}),close:vi.fn(async()=>{order.push('claude');})},dispatch={call:vi.fn(),status:()=>({pending:0,busy:false,inhibited:false,closed:false}),whenIdle:vi.fn(async()=>{}),close:vi.fn(async()=>{order.push('interim');})};
    const pollApply=vi.fn(async()=>({outcome:'success',snapshot:{liveCount:1,scheduledCount:0,inserted:1,transitions:0,visibleChanges:0}})),changed=vi.fn();
    const runtime={storage:'d1',initialize:vi.fn(async()=>{}),close:vi.fn(async()=>{}),databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),corrections:dispatch,claudeReviewer:vi.fn(()=>claude),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{poll:{apply:pollApply},status:{changed},quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    mocks.poll.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})));
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal,runtime});
    try{await vi.advanceTimersByTimeAsync(0);
      // The serving process is the one that claims the corrections writer (#1485 round 3).
      expect(runtime.initialize).toHaveBeenCalledWith(ctrl.signal,{correctionsWriter:true});expect(runtime.claudeReviewer).toHaveBeenCalledOnce();expect(mocks.periodic.filter(o=>o.label==='Claude collaborator v0')).toHaveLength(1);expect((mocks.periodic.find(o=>o.label==='Claude collaborator v0')as any).intervalMs).toBe(30000);expect((await probe('/monitor')).body.claudeReviewer).toMatchObject({enabled:true,pending:0});
      await (runtime.poll.poll.apply as any)({});await vi.advanceTimersByTimeAsync(0);expect(claude.wake).toHaveBeenCalledOnce();expect(mocks.db).not.toHaveBeenCalled();
    }finally{ctrl.abort();await running;}
    expect(order).toEqual(['claude','interim']);expect(dispatch.close).toHaveBeenCalledOnce();expect(runtime.poll.poll.apply).toBe(pollApply);
  });
  it('instant reviewer: opt-in, wakes on poll changes, probes its tools, reports on /monitor and drains before the corrections lane',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('CLAUDE_INSTANT_REVIEW','on');vi.stubEnv('CLAUDE_API_KEY','test-key');vi.stubEnv('GROK_CORRECTIONS_TOKEN','t'.repeat(32));
    const fetchMock=vi.fn(async(_url:unknown,_init?:unknown)=>new Response('{"input_tokens":1}',{status:200}));vi.stubGlobal('fetch',fetchMock);
    const order:string[]=[],instant={wake:vi.fn(),runNow:vi.fn(),status:()=>({enabled:true,running:false,spentUsdToday:0}),close:vi.fn(async()=>{order.push('instant');})},dispatch={call:vi.fn(),status:()=>({pending:0,busy:false,inhibited:false,closed:false}),whenIdle:vi.fn(async()=>{}),close:vi.fn(async()=>{order.push('interim');})};
    const pollApply=vi.fn(async()=>({outcome:'success',snapshot:{liveCount:1,scheduledCount:0,inserted:0,transitions:1,visibleChanges:0}})),changed=vi.fn();
    // The writer lease is released first on shutdown, before the reviewers' in-flight work (Oct 13).
    const runtime={storage:'d1',initialize:vi.fn(async()=>{}),close:vi.fn(async()=>{}),relinquishCorrectionsWriter:vi.fn(async()=>{order.push('release');}),databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),corrections:dispatch,claudeReviewer:vi.fn(),instantReviewer:vi.fn(()=>instant),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{poll:{apply:pollApply},status:{changed},quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    mocks.poll.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})));
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal,runtime});
    try{await vi.advanceTimersByTimeAsync(0);
      expect(runtime.instantReviewer).toHaveBeenCalledOnce();expect(runtime.claudeReviewer).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.some(c=>String(c[0]).endsWith('/v1/messages/count_tokens'))).toBe(true);
      expect((await probe('/monitor')).body.instantReviewer).toMatchObject({enabled:true});
      await (runtime.poll.poll.apply as any)({});await vi.advanceTimersByTimeAsync(0);expect(instant.wake).toHaveBeenCalledOnce();
    }finally{ctrl.abort();await running;vi.unstubAllGlobals();}
    expect(order).toEqual(['release','instant','interim']);
  });
  // Round 2 of the #1497 review: startup may already hold the writer when it is aborted or fails.
  it('releases the corrections writer when startup is aborted after initialize, or initialize fails',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');
    const make=(initialize:()=>Promise<void>)=>({storage:'d1',initialize:vi.fn(initialize),close:vi.fn(async()=>{}),relinquishCorrectionsWriter:vi.fn(async()=>{}),databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),claudeReviewer:vi.fn(),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime);
    const ctrl=new AbortController(),aborted=make(async()=>{ctrl.abort();});
    await runServe({signal:ctrl.signal,runtime:aborted});
    expect(aborted.relinquishCorrectionsWriter).toHaveBeenCalledOnce();
    const failed=make(async()=>{throw Error('Native worker import contract mismatch');});
    await expect(runServe({signal:new AbortController().signal,runtime:failed})).rejects.toThrow('Native worker import contract mismatch');
    expect(failed.relinquishCorrectionsWriter).toHaveBeenCalledOnce();
    // The HTTP port cannot be bound after the writer was claimed.
    mocks.listenError=Error('EADDRINUSE');
    try{
      const unbound=make(async()=>{});(unbound as any).corrections={call:vi.fn(),status:()=>({pending:0,busy:false,inhibited:false,closed:false}),whenIdle:async()=>{},close:async()=>{}};
      await expect(runServe({signal:new AbortController().signal,runtime:unbound})).rejects.toThrow('EADDRINUSE');
      expect(unbound.relinquishCorrectionsWriter).toHaveBeenCalledOnce();
    }finally{mocks.listenError=null;}
  });
  // Round 6 of the #1497 review: the entrypoint initializes the runtime before runServe; a SIGTERM in between
  // leaves runServe a signal already aborted, and it must still hand the writer over.
  it('a serve started with its signal already aborted still releases the writer',async()=>{
    const runtime={storage:'d1',initialize:vi.fn(async()=>{}),close:vi.fn(async()=>{}),relinquishCorrectionsWriter:vi.fn(async()=>true),databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),claudeReviewer:vi.fn(),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    await runServe({signal:AbortSignal.abort(),runtime});
    expect(runtime.relinquishCorrectionsWriter).toHaveBeenCalledOnce();expect(runtime.initialize).not.toHaveBeenCalled();
  });
  it('goes on shutting down when the release did not hand the lease over (the runtime reports it)',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');
    const runtime={storage:'d1',initialize:vi.fn(async()=>{}),close:vi.fn(async()=>{}),relinquishCorrectionsWriter:vi.fn(async()=>false),databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),corrections:{call:vi.fn(),status:()=>({pending:0,busy:false,inhibited:false,closed:false}),whenIdle:async()=>{},close:async()=>{}},claudeReviewer:vi.fn(),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{poll:{apply:vi.fn()},status:{changed:vi.fn()},quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    mocks.poll.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})));
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal,runtime});
    await vi.advanceTimersByTimeAsync(0);ctrl.abort();await running;
    expect(runtime.relinquishCorrectionsWriter).toHaveBeenCalledOnce();expect(runtime.close).toHaveBeenCalledOnce();
  });
  it('instant reviewer stays off when its tools are rejected at startup, and by default',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('CLAUDE_INSTANT_REVIEW','on');vi.stubEnv('CLAUDE_API_KEY','test-key');
    vi.stubGlobal('fetch',vi.fn(async()=>new Response('{"error":"bad schema"}',{status:400})));
    const instant={wake:vi.fn(),runNow:vi.fn(),status:()=>({enabled:true}),close:vi.fn(async()=>{})};
    const pollApply=vi.fn(async()=>({outcome:'success',snapshot:{liveCount:1,scheduledCount:0,inserted:1,transitions:0,visibleChanges:0}}));
    const runtime={storage:'d1',initialize:async()=>{},close:async()=>{},databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),corrections:{call:vi.fn(),status:()=>({pending:0,busy:false,inhibited:false,closed:false}),whenIdle:async()=>{},close:async()=>{}},claudeReviewer:vi.fn(),instantReviewer:vi.fn(()=>instant),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{poll:{apply:pollApply},status:{changed:vi.fn()},quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    mocks.poll.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})));
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal,runtime});
    try{await vi.advanceTimersByTimeAsync(0);await vi.advanceTimersByTimeAsync(0);
      expect((await probe('/monitor')).body.instantReviewer).toMatchObject({enabled:false,reason:'tools_rejected_400'});
      await (runtime.poll.poll.apply as any)({});await vi.advanceTimersByTimeAsync(0);expect(instant.wake).not.toHaveBeenCalled();
    }finally{ctrl.abort();await running;vi.unstubAllGlobals();}
    vi.unstubAllEnvs();vi.stubEnv('ENABLE_CHAT_INGEST','false');
    const off={...runtime,instantReviewer:vi.fn()} as unknown as NativeWorkerRuntime;
    const ctrl2=new AbortController(),running2=runServe({signal:ctrl2.signal,runtime:off});
    try{await vi.advanceTimersByTimeAsync(0);expect(off.instantReviewer).not.toHaveBeenCalled();expect((await probe('/monitor')).body).not.toHaveProperty('instantReviewer');}
    finally{ctrl2.abort();await running2;}
  });
  it('defaultOFF does not load Claude sources, arm cadence or change native writes',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');const runtime={storage:'d1',initialize:async()=>{},close:async()=>{},databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),claudeReviewer:vi.fn(),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    mocks.poll.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})));const ctrl=new AbortController(),running=runServe({signal:ctrl.signal,runtime});
    try{await vi.advanceTimersByTimeAsync(0);expect(runtime.claudeReviewer).not.toHaveBeenCalled();expect(mocks.periodic.some(o=>o.label==='Claude collaborator v0')).toBe(false);expect((await probe('/monitor')).body).not.toHaveProperty('claudeReviewer');expect((await probe('/monitor')).body.reviewers).toMatchObject({writes:'on',ready:true});}finally{ctrl.abort();await running;}
  });
  it('a Claude startup source failure leaves ingestion and the live interim reviewer available',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('CLAUDE_REVIEW_ENABLED','on');const runtime={storage:'d1',initialize:async()=>{},close:async()=>{},databaseStatus:()=>({schemaCompatible:true}),databaseReachable:async()=>true,reviewerStatus:()=>({writes:'on',ready:true}),claudeReviewer:vi.fn(()=>{throw Error('inert-source-failure');}),chat:{quarantineStatus:()=>({open:0,held:0,countedAt:null})},poll:{quota:{drain:async()=>{}},classifier:{drainDemandWrites:async()=>{}}}}as unknown as NativeWorkerRuntime;
    mocks.poll.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})));const ctrl=new AbortController(),running=runServe({signal:ctrl.signal,runtime});
    try{await vi.advanceTimersByTimeAsync(0);expect((await probe('/ready')).status).toBe(200);expect((await probe('/monitor')).body.claudeReviewer).toMatchObject({enabled:true,inhibited:true,reason:'startup_unavailable'});expect(mocks.periodic.some(o=>o.label==='Claude collaborator v0')).toBe(false);expect((await probe('/monitor')).body.reviewers).toMatchObject({writes:'on',ready:true});}finally{ctrl.abort();await running;}
  });
  it('routes complete native MCP and protected metadata through matching shared reviewers and configures one bounded ticker only with explicitcadenceon',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('REVIEW_MCP_CADENCE','on');
    const handler=(role:string)=>({handle:vi.fn(async(_req:IncomingMessage,res:ServerResponse)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({role}));}),close:vi.fn(async()=>{})});
    const batch=handler('batch'),scheduled=handler('scheduled'),tick=vi.fn(async()=>{});
    mocks.nativeMcpConfig.mockReturnValue({status:'on',mcp:{}});
    mocks.nativeReviewers={status:{writes:'on',ready:true},batch:handler('legacy-batch'),scheduled:handler('legacy-scheduled'),mcpBatch:batch,mcpScheduled:scheduled,mcpEvents:{tick}};
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal});
    try{
      await vi.advanceTimersByTimeAsync(0);
      for(const [path,role] of [['/internal/mcp/batch','batch'],['/.well-known/oauth-protected-resource/internal/mcp/batch','batch'],['/internal/mcp/scheduled','scheduled'],['/.well-known/oauth-protected-resource/internal/mcp/scheduled','scheduled']]){
        expect(await probe(path!)).toEqual({status:200,body:{role}});
      }
      const timers=mocks.periodic.filter(p=>p.label==='native reviewer events');expect(timers).toHaveLength(1);
      expect(timers[0]!.enabled?.()).toBe(true);expect((timers[0] as any).intervalMs).toBe(30000);
      expect((await probe('/monitor')).body.nativeMcp).toEqual({configuration:'on',configured:true,cadence:'on',cadenceConfigured:true});
      expect(mocks.db).not.toHaveBeenCalled();expect(tick).not.toHaveBeenCalled();
    }finally{ctrl.abort();await running;}
    expect(mocks.nativeReviewers.batch.close).toHaveBeenCalledTimes(1);expect(mocks.nativeReviewers.scheduled.close).toHaveBeenCalledTimes(1);
  });
  it.each([[undefined,'off'],['','off'],['off','off'],['false','invalid'],['unexpected-private-setting','invalid'],['ON','invalid'],[' on ','invalid']] as const)(
    'keeps native connection/source/subscription endpoints available with cadence %s but installs no event timer',async(flag,expected)=>{
      vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('REVIEW_MCP_CADENCE',flag);
      const handler=(role:string)=>({handle:vi.fn(async(_req:IncomingMessage,res:ServerResponse)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({role}));}),close:vi.fn(async()=>{})});
      const tick=vi.fn(async()=>{});mocks.nativeMcpConfig.mockReturnValue({status:'on',mcp:{}});
      mocks.nativeReviewers={status:{writes:'on',ready:true},batch:handler('legacy-batch'),scheduled:handler('legacy-scheduled'),mcpBatch:handler('batch'),mcpScheduled:handler('scheduled'),mcpEvents:{tick}};
      const ctrl=new AbortController(),running=runServe({signal:ctrl.signal});
      try{
        await vi.advanceTimersByTimeAsync(0);
        for(const [path,role] of [['/internal/mcp/batch','batch'],['/.well-known/oauth-protected-resource/internal/mcp/batch','batch'],['/internal/mcp/scheduled','scheduled'],['/.well-known/oauth-protected-resource/internal/mcp/scheduled','scheduled']])expect(await probe(path!)).toEqual({status:200,body:{role}});
        expect(mocks.periodic.filter(p=>p.label==='native reviewer events')).toHaveLength(0);
        expect((await probe('/monitor')).body.nativeMcp).toEqual({configuration:'on',configured:true,cadence:expected,cadenceConfigured:false});
        expect(JSON.stringify((await probe('/monitor')).body)).not.toContain('unexpected-private-setting');
        expect(tick).not.toHaveBeenCalled();expect(mocks.db).not.toHaveBeenCalled();
      }finally{ctrl.abort();await running;}
    },
  );
  it('does not arm cadenceon without a complete native event integration and reports only local configuration',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('REVIEW_MCP_CADENCE','on');
    mocks.nativeMcpConfig.mockReturnValue({status:'on',mcp:{}});
    mocks.nativeReviewers={status:{writes:'invalid',ready:false}};
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal});
    try{
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.periodic.filter(p=>p.label==='native reviewer events')).toHaveLength(0);
      expect((await probe('/monitor')).body.nativeMcp).toEqual({configuration:'on',configured:false,cadence:'on',cadenceConfigured:false});
      expect(mocks.db).not.toHaveBeenCalled();
    }finally{ctrl.abort();await running;}
  });
  it('leaves native MCP routes, source and event ticker absent with defaultOFF',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');vi.stubEnv('REVIEW_POSTGRES_WRITES','off');
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal});
    try{
      await vi.advanceTimersByTimeAsync(0);
      const writeHead=vi.fn(),end=vi.fn();
      await mocks.handler!({method:'POST',url:'/internal/mcp/batch',headers:{host:'localhost'}} as IncomingMessage,{writeHead,end} as unknown as ServerResponse);
      expect(writeHead.mock.calls[0]![0]).toBe(404);expect(mocks.periodic.some(p=>p.label==='native reviewer events')).toBe(false);
      expect((await probe('/monitor')).body).not.toHaveProperty('nativeMcp');expect(mocks.db).not.toHaveBeenCalled();
    }finally{ctrl.abort();await running;}
  });
  it('reports YouTube transport/observation degradation without restarting the poller or querying the database', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const ctrl = new AbortController(), fatal = vi.fn();
    const running = runServe({signal:ctrl.signal,onFatal:fatal});
    try {
      await vi.advanceTimersByTimeAsync(0);
      for (const transportUnhealthy of ['request clock discontinuity', null]) {
        mocks.youtubeStatus.mockReturnValue({mode:'fallback',degraded:true,transportUnhealthy});
        expect((await probe('/ready'))).toMatchObject({status:503,body:{ok:false,ready:false,youtubeStatus:{degraded:true}}});
        expect((await probe('/health'))).toMatchObject({status:200,body:{ok:true,ready:false}});
      }
      mocks.youtubeStatus.mockReturnValue({mode:'fallback',degraded:false,transportUnhealthy:null});
      expect((await probe('/ready')).status).toBe(200);
      expect(fatal).not.toHaveBeenCalled(); expect(mocks.db).not.toHaveBeenCalled();
    } finally {ctrl.abort();await running;}
  });
  it('keeps the Sentry heartbeat going while /ready waits for a provider omission to settle', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal, onFatal: vi.fn() });
    try {
      await vi.advanceTimersByTimeAsync(0);
      // The provider definitively omits an eligible video: not ready, not an outage.
      mocks.youtubeStatus.mockReturnValue({mode:'fallback',degraded:true,alertable:false,transportUnhealthy:null});
      expect((await probe('/ready')).status).toBe(503);
      expect(mocks.heartbeat!.snapshot()).toMatchObject({ ok: true, statusReady: true });
      mocks.youtubeStatus.mockReturnValue({mode:'fallback',degraded:true,alertable:true,transportUnhealthy:null});
      expect(mocks.heartbeat!.snapshot()).toMatchObject({ ok: true, statusReady: false });
    } finally { ctrl.abort(); await running; }
  });
  it('keeps a real transport latch unready after poll failure counters reset', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const platform = await import('@tsukimi/platform');
    const status = await vi.importActual<typeof import('../lib/youtube-status')>('../lib/youtube-status');
    const poll = await vi.importActual<typeof import('./poll')>('./poll');
    const { pollDataMonitor } = await import('../lib/poll-data-monitor');
    // Establish healthy fallback control without any DB/provider calls.
    const time = Date.now();
    await status.runYouTubeStatusFrame({ frame: 1, dispatchAt: 0, expiresAt: 10000 }, 'test-key123', new AbortController().signal, {
      clock: { wall: () => time, monotonic: () => 0 },
      claim: async () => ({ serverNowMs: time, receipt: { mode: 'fallback', generation: 1, frame: null,
        overflow: false, work: [], legacy: false, bucket: 'ordinary', keySuffix: 'key123', attempts: 1,
        serverNowMs: time, expiresAtMs: time + 10000, day: '2026-09-25', chargedDays: ['2026-09-25'] } }),
      fetch: vi.fn(), apply: vi.fn(), changed: vi.fn(),
    });
    mocks.youtubeStatus.mockImplementation(status.youtubeStatusHealth);
    const ctrl = new AbortController(), fatal = vi.fn();
    const running = runServe({ signal: ctrl.signal, onFatal: fatal });
    const adapter = vi.spyOn(platform.youtubeAdapter, 'fetchChannelSnapshot').mockImplementation(async () => {
      platform.assertYouTubeTransportHealthy();
      throw new Error('Should be denied before network');
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect((await probe('/ready')).status).toBe(200);
      expect(() => platform.failYouTubeTransport('regression clock fault')).toThrow('regression clock fault');
      const writes: Record<string, unknown>[] = [];
      const dbi = { update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { writes.push(values); } }) }) };
      const row = { link_id: 'latched-link', channel_id: 'channel', platform: 'youtube' as const,
        platform_channel_id: 'channel', last_polled_at: null, poll_interval_seconds: 300 };
      const result = await poll.pollOneChannelInner(dbi as never, row);
      expect(result.outcome).toBe('adapter_failed');
      expect(writes).toHaveLength(1);
      expect(writes[0]).not.toHaveProperty('lastSuccessfulPollAt');
      for (let i = 0; i < 3; i++) pollDataMonitor.record('youtube', row.link_id, result.outcome);
      expect(pollDataMonitor.snapshot().ready).toBe(false);
      pollDataMonitor.record('youtube', row.link_id, 'quota_deferred');
      expect(pollDataMonitor.snapshot().ready).toBe(true);
      expect((await probe('/ready'))).toMatchObject({ status: 503, body: { ready: false,
        youtubeStatus: { degraded: true, transportUnhealthy: 'regression clock fault' } } });
      expect((await probe('/health')).status).toBe(200);
      expect(fatal).not.toHaveBeenCalled();
      expect(mocks.db).not.toHaveBeenCalled();
    } finally { adapter.mockRestore(); ctrl.abort(); await running; }
  });
  it('reports chat startup/degradation without restarting a healthy main poller', async () => {
    const ctrl = new AbortController();
    const fatal = vi.fn();
    const running = runServe({ signal: ctrl.signal, onFatal: fatal });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      const onStateChange = mocks.chat.mock.calls[0]![0].onStateChange as (state: ChatReconcileState) => void;
      expect((await probe('/ready')).status).toBe(503);
      const health = await probe('/health');
      expect(health.status).toBe(200);
      expect(health.body.websub).toMatchObject({ state: 'degraded', reason: 'hub_circuit_open' });
      expect(health.body.classifier).toMatchObject({ running: false, started: 0, errors: 0 });
      expect(health.body.polling).toMatchObject({batch:8,tickMs:30000,nominalPollsPerMinute:16});
      expect(health.body.release).toMatchObject({commit:null,builtAt:null,requiredMigration:'0092_channel_poll_leases'});
      expect(health.body.database).toMatchObject({schemaCompatible:true,effectiveStartupStatementTimeoutMs:120000});
      expect(mocks.db).not.toHaveBeenCalled();
      onStateChange('running');
      expect((await probe('/ready')).status).toBe(200);
      onStateChange('degraded');
      const degraded = await probe('/ready');
      expect(degraded.status).toBe(503);
      expect(degraded.body).toMatchObject({ ok: false, ready: false, chat: { state: 'degraded' } });
      expect((await probe('/health')).status).toBe(200);
      expect(fatal).not.toHaveBeenCalled();
    } finally { ctrl.abort(); await running; }
  });

  it('keeps intentionally disabled chat ready', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect((await probe('/ready')).body).toMatchObject({ ok: true, chat: { state: 'disabled' } });
    } finally { ctrl.abort(); await running; }
  });
  it('reports missing schema compatibility without querying the database in health requests',async()=>{
    vi.stubEnv('ENABLE_CHAT_INGEST','false');mocks.databaseStatus.mockReturnValue({schemaCompatible:false});
    const ctrl=new AbortController(),running=runServe({signal:ctrl.signal});
    try { await vi.advanceTimersByTimeAsync(0);expect((await probe('/health')).status).toBe(200);expect((await probe('/ready')).status).toBe(503);expect(mocks.db).not.toHaveBeenCalled(); }
    finally {ctrl.abort();await running;}
  });

  it('marks an unexpected chat exit degraded rather than leaving readiness green', async () => {
    mocks.chat.mockRejectedValue(new Error('unexpected'));
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await probe('/ready')).body.chat.state).toBe('degraded');
      expect((await probe('/health')).status).toBe(200);
    } finally { ctrl.abort(); await running; }
  });
  it('keeps /health up only while the watchdog defers a database-wide stall', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const ctrl = new AbortController(), fatal = vi.fn();
    const running = runServe({ signal: ctrl.signal, onFatal: fatal });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.watchdog?.databaseReachable).toBeTypeOf('function');
      const stalled = { ok: false, status: 'stalled', reason: 'tick_stalled', staleAfterMs: 240_000,
        lastSuccessfulTickAtMs: null, successfulTickAgeMs: null };
      mocks.snapshot.mockReturnValue(stalled);
      expect((await probe('/health')).status).toBe(503);
      mocks.watchdog!.onDeferralChange!(true, stalled);
      expect(await probe('/health')).toMatchObject({ status: 200,
        body: { ok: true, ready: false, status: 'stalled', watchdog: { deferredForDatabase: true } } });
      expect((await probe('/ready')).status).toBe(503);
      // External alerting keeps the outage signal while Render's check stays up.
      expect(await probe('/monitor')).toMatchObject({ status: 503,
        body: { ok: false, watchdog: { deferredForDatabase: true } } });
      mocks.watchdog!.onDeferralChange!(false, stalled);
      expect(await probe('/health')).toMatchObject({ status: 503, body: { watchdog: { deferredForDatabase: false } } });
      expect(fatal).not.toHaveBeenCalled();
      expect(mocks.db).not.toHaveBeenCalled();
    } finally { ctrl.abort(); await running; }
  });
  it('names a D1-side failure streak as the reason for a deferral, and only that', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal, onFatal: vi.fn() });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const warnings = () => vi.mocked(log.warn).mock.calls.filter(([message]) => message.includes('deferring restart'));
      const streak = { ok: false, reason: 'consecutive_failures', failureCause: 'database' };
      mocks.watchdog!.onDeferralChange!(true, streak);
      expect(warnings().at(-1)).toEqual([expect.stringMatching(/failing on the D1 side/), expect.objectContaining({ cause: 'database_side_failures', pollHealth: streak })]);
      // A wedged tick that the probe could not clear keeps its own wording, whatever the streak behind it.
      mocks.watchdog!.onDeferralChange!(true, { ok: false, reason: 'tick_stalled', failureCause: 'database' });
      expect(warnings().at(-1)![0]).toMatch(/does not answer a fresh connection/);
      expect(warnings().at(-1)![1]).not.toHaveProperty('cause');
    } finally { ctrl.abort(); await running; }
  });
  it('PostgreSQL mode ignores REVIEW_NATIVE_WRITES: no reviewer status, same reviewer routes', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    vi.stubEnv('GROK_CORRECTIONS_TOKEN', '');
    vi.stubEnv('REVIEW_NATIVE_WRITES', 'on');
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal });
    const post = async (path: string) => {
      const writeHead = vi.fn(), end = vi.fn();
      await mocks.handler!({ method: 'POST', url: path, headers: { host: 'localhost' } } as IncomingMessage,
        { writeHead, end, setHeader: vi.fn() } as unknown as ServerResponse);
      return { status: writeHead.mock.calls[0]![0], body: end.mock.calls[0]![0] };
    };
    try {
      await vi.advanceTimersByTimeAsync(0);
      for (const path of ['/health', '/ready', '/monitor']) expect((await probe(path)).body).not.toHaveProperty('reviewers');
      expect(await post('/mcp/corrections')).toEqual({ status: 503, body: JSON.stringify({ error: 'correction_writer_disabled' }) });
      for (const path of ['/internal/cursor-review', '/internal/scheduled-review']) expect(await post(path)).toEqual({ status: 404, body: 'not found\n' });
      expect(mocks.db).not.toHaveBeenCalled();
    } finally { ctrl.abort(); await running; }
  });
  it('PostgreSQL mode adds no chat quarantine field', async () => {
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      (mocks.chat.mock.calls[0]![0].onStateChange as (state: ChatReconcileState) => void)('running');
      for (const path of ['/health', '/ready', '/monitor']) expect((await probe(path)).body.chat).toEqual({ state: 'running' });
      for (const path of ['/health', '/ready', '/monitor']) expect((await probe(path)).body).not.toHaveProperty('d1Transport');
      expect(mocks.heartbeat!.snapshot()).not.toHaveProperty('chatQuarantineClear');
      expect(mocks.chat.mock.calls[0]![0].store).toBeUndefined();
      expect(mocks.db).not.toHaveBeenCalled();
    } finally { ctrl.abort(); await running; }
  });
  // Oct 30 audit: any open quarantine withheld the poll heartbeat, so the 24-hour
  // capped holds kept the poll-loop monitor blind (44% of the window since Oct 16).
  // A quarantine says nothing about the poll loop; /monitor and Sentry report it.
  it('native mode reports chat quarantines on every health surface; neither /ready nor the heartbeat depends on them', async () => {
    let quarantines: { open: number | null; held: number; countedAt: number | null } = { open: null, held: 0, countedAt: null };
    const quarantineStatus = vi.fn(() => quarantines);
    const runtime = {
      storage: 'd1', initialize: async () => undefined, close: async () => undefined,
      databaseStatus: () => ({ storage: 'd1', schemaCompatible: true }), databaseReachable: async () => true,
      reviewerStatus: () => ({ writes: 'off', ready: false }),
      chat: { storage: 'd1', quarantineStatus },
      poll: { quota: { drain: async () => undefined }, classifier: { drainDemandWrites: async () => undefined } },
    } as unknown as NativeWorkerRuntime;
    // Native shutdown joins every producer, so these settle on abort.
    const untilAbort = ({ signal }: { signal: AbortSignal }) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    mocks.poll.mockImplementation(untilAbort);
    mocks.chat.mockImplementation(untilAbort);
    const ctrl = new AbortController(), fatal = vi.fn();
    const running = runServe({ signal: ctrl.signal, onFatal: fatal, runtime });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.chat.mock.calls[0]![0].store).toBe(runtime.chat);
      (mocks.chat.mock.calls[0]![0].onStateChange as (state: ChatReconcileState) => void)('running');
      for (const path of ['/health', '/ready', '/monitor']) {
        expect((await probe(path)).body.chat).toEqual({ state: 'running', quarantines: { open: null, held: 0, countedAt: null } });
      }
      const countedAt = Date.now();
      for (const next of [{ open: 1, held: 0, countedAt }, { open: 0, held: 1, countedAt }, { open: null, held: 1, countedAt: null }]) {
        quarantines = next;
        // A restart cannot release a quarantine: readiness and liveness stay up.
        expect(await probe('/ready')).toMatchObject({ status: 200, body: { ok: true, ready: true, chat: { state: 'running', quarantines: next } } });
        expect(await probe('/monitor')).toMatchObject({ status: 200, body: { chat: { quarantines: next } } });
        quarantineStatus.mockClear();
        const snapshot = mocks.heartbeat!.snapshot();
        expect(snapshot).toMatchObject({ ok: true, dataReady: true, statusReady: true });
        expect(snapshot).not.toHaveProperty('chatQuarantineClear');
        expect(quarantineStatus).not.toHaveBeenCalled();
      }
      expect(fatal).not.toHaveBeenCalled();
      expect(mocks.db).not.toHaveBeenCalled();
    } finally { ctrl.abort(); await running; }
  });
  // Worker request meter (R6): /monitor reads in-memory counters; the chat lane is labelled.
  it('native /monitor carries the in-memory D1 transport meter; the other paths and PostgreSQL do not', async () => {
    // Integration guard for the merged D1 base: PG-only switches must not
    // construct a source/config factory or install native review emission.
    vi.stubEnv('REVIEW_MCP_EVENTS', 'on');
    vi.stubEnv('REVIEW_MCP_CADENCE', 'on');
    mocks.nativeMcpConfig.mockReturnValue({ status: 'on', mcp: {} });
    const { attachD1TransportMeter, currentD1Label } = await import('../lib/d1-transport-meter');
    const observe = attachD1TransportMeter();
    const runtime = {
      storage: 'd1', initialize: async () => undefined, close: async () => undefined,
      databaseStatus: () => ({ storage: 'd1', schemaCompatible: true }), databaseReachable: async () => true,
      reviewerStatus: () => ({ writes: 'off', ready: false }),
      chat: { storage: 'd1', quarantineStatus: () => ({ open: 0, held: 0, countedAt: null }) },
      poll: { quota: { drain: async () => undefined }, classifier: { drainDemandWrites: async () => undefined } },
    } as unknown as NativeWorkerRuntime;
    const untilAbort = ({ signal }: { signal: AbortSignal }) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    let chatLabel: string | undefined;
    mocks.poll.mockImplementation(untilAbort);
    mocks.chat.mockImplementation((options: { signal: AbortSignal }) => { chatLabel = currentD1Label(); return untilAbort(options); });
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal, runtime });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(chatLabel).toBe('chat');
      expect(mocks.nativeMcpConfig).not.toHaveBeenCalled();
      expect(mocks.periodic.some(p => p.label === 'native reviewer events')).toBe(false);
      for (const path of ['/health', '/ready', '/monitor']) expect((await probe(path)).body).not.toHaveProperty('nativeMcp');
      const nativeStatus = vi.fn(), nativeBody = vi.fn();
      await mocks.handler!({ method: 'POST', url: '/internal/mcp/batch', headers: { host: 'localhost' } } as IncomingMessage,
        { writeHead: nativeStatus, end: nativeBody } as unknown as ServerResponse);
      expect(nativeStatus.mock.calls[0]![0]).toBe(404);
      const before = (await probe('/monitor')).body.d1Transport;
      expect(before).toMatchObject({ warnMonthlyRequests: 4_500_000, total: { requests: expect.any(Number) } });
      observe({ mode: 'batch', statements: 4, bytes: 10, ok: true, ms: 3 });
      expect((await probe('/monitor')).body.d1Transport.total.requests).toBe(before.total.requests + 1);
      for (const path of ['/health', '/ready']) expect((await probe(path)).body).not.toHaveProperty('d1Transport');
      expect(mocks.db).not.toHaveBeenCalled();
    } finally { ctrl.abort(); await running; }
  });
  it('PostgreSQL mode keeps Cursor batch dispatch on CURSOR_REVIEW_BATCH_ENABLED alone', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    vi.stubEnv('REVIEW_NATIVE_WRITES', 'off');
    vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED', 'true');
    const { log } = await import('../lib/log');
    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const batches = mocks.periodic.find(options => options.label === 'Cursor review batches')!;
      expect(batches.enabled!()).toBe(true);
      vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED', 'false');
      expect(batches.enabled!()).toBe(false);
      expect(vi.mocked(log.warn).mock.calls.map(([message]) => message)).not.toContainEqual(expect.stringMatching(/REVIEW_NATIVE_WRITES|Cursor review batches held/));
    } finally { ctrl.abort(); await running; }
  });
});
