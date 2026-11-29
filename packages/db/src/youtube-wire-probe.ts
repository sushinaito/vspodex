/** Explicit local experiment, not part of hosted/CI application execution. */
import { createServer, connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { createYouTubeAdmission, executeYouTubeCommit } from './youtube-admission';
import { addYouTubeQuotaUsage } from './youtube-quota';
import { applyChannelSnapshot, type SnapshotStream } from './ingest';
import { createYouTubeTestFixture } from './youtube-test-fixture';

const url = new URL(process.env.TSUKIMI_TEST_DATABASE_URL ?? 'http://invalid');
if (!['127.0.0.1','localhost'].includes(url.hostname) || url.pathname !== '/tsukimi_pr_test') throw Error('Explicit isolated localhost test DB required');
const ns='yt_'+randomUUID().replaceAll('-','');
let bytes=0,queries=0;
const proxy=createServer(client=>{
  const backend=connect({host:url.hostname,port:Number(url.port)});
  backend.on('data',chunk=>{bytes+=chunk.byteLength;client.write(chunk);});
  client.on('data',chunk=>backend.write(chunk));
  backend.on('end',()=>client.end());client.on('end',()=>backend.end());
  backend.on('error',()=>client.destroy());client.on('error',()=>backend.destroy());
});
await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
const address=proxy.address();if (!address || typeof address==='string') throw Error('proxy');
const wireUrl=new URL(url);wireUrl.port=String(address.port);
const pg=postgres(wireUrl.href,{max:1,prepare:false,max_pipeline:0,onnotice:()=>{},
  connection:{search_path:ns+',public'},debug:()=>{queries++;}});
const db=drizzle(pg);
const baselinePath=fileURLToPath(new URL('./.youtube-baseline-probe.ts',import.meta.url));
const at='2026-09-22T12:00:00Z', frame=Math.floor(Date.parse(at)/30_000);
const metrics:Record<string,unknown>={protocol:'PostgreSQL server-to-client bytes through a local TCP proxy; TLS/network framing excluded',base:'864316c792d649d482fe3a39b8c8f888bb24b0c8'};
async function measure(fn:()=>Promise<unknown>) {
  const b=bytes,q=queries,t=performance.now();await fn();
  return {bytes:bytes-b,queries:queries-q,ms:Number((performance.now()-t).toFixed(3))};
}
try {
  metrics.bootstrap=await measure(async()=>{await pg`SELECT 1`;});
  await createYouTubeTestFixture(pg,ns,at);
  writeFileSync(baselinePath,execFileSync('git',['show','864316c792d649d482fe3a39b8c8f888bb24b0c8:packages/db/src/ingest.ts']));
  const baseline=await import(baselinePath) as {applyChannelSnapshot:typeof applyChannelSnapshot};
  const channel=randomUUID(),owner='UC'+'a'.repeat(22);
  await pg.unsafe(`INSERT INTO ${ns}.channel VALUES($1,true,'approved')`,[channel]);
  await pg.unsafe(`INSERT INTO ${ns}.channel_platform_link VALUES($1,'youtube',$2)`,[channel,owner]);
  type Metric = Awaited<ReturnType<typeof measure>>;
  const samples:{count:number;name:string|undefined;old:Metric;legacy:Metric;fast:Metric;fallback:Metric}[]=[];
  for (const count of [0,1,5,6,7,8,9,10]) for (const [name,title] of [['short','a'],['representative','【APEX】フルパハシゴ2軒目/山P、かみとさん【ぶいすぽっ！/英リサ】'],['long','配信タイトル'.repeat(30)]]) {
    await pg.unsafe(`TRUNCATE ${ns}.stream,${ns}.stream_status_history,${ns}.notification_outbox,${ns}.stream_viewer_snapshot`);
    const streams:SnapshotStream[]=Array.from({length:count},(_,i)=>({platformVideoId:String(i).padStart(11,'0'),title:title!,
      description:'same metadata',status:'ended',scheduledStartAt:null,actualStartAt:new Date('2026-09-21T12:00:00Z'),
      actualEndAt:new Date('2026-09-21T13:00:00Z'),thumbnailUrl:null,concurrentViewers:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null}));
    const args={channelId:channel,platform:'youtube' as const,streams};
    await applyChannelSnapshot(db,args);
    // Existing worker owns an outer poll transaction and ingestion savepoint.
    const run=(fn:typeof applyChannelSnapshot)=>db.transaction(tx=>tx.transaction(stx=>fn(stx,args)));
    const old=await measure(()=>run(baseline.applyChannelSnapshot));
    const legacy=await measure(()=>run(applyChannelSnapshot));
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since='2026-09-20'`);
    await run(applyChannelSnapshot); // evidence initialization is a one-time change
    const fast=await measure(()=>run(applyChannelSnapshot));
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fallback'`);
    const fallback=await measure(()=>run(applyChannelSnapshot));
    samples.push({count,name,old,legacy,fast,fallback});
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='legacy',strict_since=NULL`);
  }
  metrics.fullIngest=samples;
  const oldAccounting=()=>addYouTubeQuotaUsage(db,'2026-09-22','key123',1);
  const authorize=createYouTubeAdmission(()=>db,60000);
  const admission=()=>authorize({bucket:'ordinary',keySuffix:'key123',attempts:1});
  metrics.oldAccounting=await measure(oldAccounting);
  metrics.legacyAdmission=await measure(admission);
  await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since='2026-09-20'`);
  metrics.strictAdmission=await measure(admission);
  metrics.failedHttp={debitRetained:true,additionalResponseBytes:0};
  const frames:{mode:string;count:number;owners:number;first:Metric;duplicate:Metric;idle:Metric;clockProbe:Metric}[]=[];
  for (const mode of ['legacy','fast','fallback','maintenance']) for (const [count,owners] of [[0,1],[1,1],[10,1],[27,20],[50,50],[51,51],[100,100],[101,100]]) {
    await pg.unsafe(`TRUNCATE ${ns}.stream;UPDATE ${ns}.youtube_status_frame SET last_frame=-1,cursor_video=''`);
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode=$1`,[mode]);
    await pg.unsafe(`INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,status,is_hidden)
      SELECT $1,'youtube',lpad(n::text,11,'0'),'scheduled',false FROM generate_series(1,$2::integer)n`,[channel,count!]);
    // Exact worker result shape, including clock metadata on rejected/idle claims.
    const claim=(expected:number|null)=>executeYouTubeCommit(()=>db,sql`SELECT youtube_status_receipt(admit_youtube_request('ordinary','status',${'key123'},${60000},${expected}::bigint)) AS permit,
      (extract(epoch FROM clock_timestamp())*1000)::double precision AS "serverNowMs"`,1000);
    const fn=()=>claim(frame);
    // Include actual mixed-owner dictionary costs, not just one channel repeated.
    const ids=[channel];
    for (let i=1;i<owners!;i++) {
      const id=randomUUID();ids.push(id);
      await pg.unsafe(`INSERT INTO ${ns}.channel VALUES($1,true,'approved')`,[id]);
      await pg.unsafe(`INSERT INTO ${ns}.channel_platform_link VALUES($1,'youtube',$2)`,[id,'UC'+String(i).padStart(22,'0')]);
    }
    await pg.unsafe(`UPDATE ${ns}.stream SET channel_id=($1::uuid[])[1+(platform_video_id::bigint%$2::int)::int]`,[ids,owners!]);
    const clockProbe=await measure(()=>claim(null));
    const first=await measure(fn),duplicate=await measure(fn);
    await pg.unsafe(`UPDATE ${ns}.test_clock SET t='2026-09-22T12:00:30Z'`);
    const idle=await measure(()=>claim(frame+1));
    await pg.unsafe(`UPDATE ${ns}.test_clock SET t='2026-09-22T12:00:00Z'`);
    frames.push({mode,count:count!,owners:owners!,first,duplicate,idle,clockProbe});
  }
  metrics.frames=frames;
  // Real success can be on the least active day: all full work denied while
  // the status reserve must remain useful. Report that additive floor honestly.
  metrics.dailyScenarios=(['legacy','fast','fallback'] as const).flatMap(mode=>[
    {name:'measured_98_youtube_full_polls_per_10min',polls:14112,existing:10,title:'representative',candidates:27},
    {name:'idle_39_youtube_channels_every_5min',polls:11232,existing:10,title:'representative',candidates:27},
    {name:'short_fields',polls:14112,existing:10,title:'short',candidates:27},
    {name:'background_exhausted',polls:0,existing:10,title:'representative',candidates:27},
    {name:'measured_row_mix_not_daily_forecast',polls:14112,existing:-1,title:'representative',candidates:27},
    {name:'empty_full_discovery',polls:14112,existing:0,title:'short',candidates:27},
  ].map(c=>{
    const mix=[[5,2],[6,4],[7,2],[8,2],[9,27],[10,61]];
    const sample=c.existing===-1 ? Object.fromEntries(['old','legacy','fast','fallback'].map(m=>[m,{bytes:mix.reduce((total,[count,n])=>total+n!*(samples.find(s=>s.count===count&&s.name===c.title)! as any)[m].bytes,0)/98}])) as any : samples.find(s=>s.count===c.existing&&s.name===c.title)!;
    const cadence=mode==='fallback'?288:2880;
    const frameBytes=frames.find(f=>f.mode===mode&&f.count===c.candidates)!.first.bytes;
    const admissionBytes=(mode==='legacy'?(metrics.legacyAdmission as any).bytes:
      (metrics.strictAdmission as any).bytes-(metrics.oldAccounting as any).bytes);
    const total=c.polls*(sample[mode].bytes-sample.old.bytes+3*admissionBytes)+cadence*frameBytes;
    // Fallback daemon still probes other 30s frames for mode/generation changes.
    const inactiveFallback=mode==='fallback'?2592*frames.find(f=>f.mode==='fallback'&&f.count===c.candidates)!.idle.bytes:0;
    return {mode,...c,deltaBytesPerDay:total+inactiveFallback,including20PercentMargin:Math.ceil(total+inactiveFallback+0.2*(c.polls*(Math.abs(sample[mode].bytes-sample.old.bytes)+3*admissionBytes)+cadence*frameBytes+inactiveFallback))+25*(metrics.bootstrap as any).bytes};
  }));
  metrics.allowances={
    // Full comments/watch/reverse receipts are not compacted. Conservative
    // payload+protocol delta cap per successful extra caller reservation.
    prepaidBytesPerDay:(300+1500+80)*600,
    extraAdapterAttempts:'per scenario: max(0,50980 - 3*fullPolls) plus 100 search attempts',
    strictExtraAdapterBytesPerAttempt:(metrics.strictAdmission as any).bytes-(metrics.oldAccounting as any).bytes,
    transitionsBytesPerDay:200*500,
    failedDbAndDualDaemonBytesPerDay:2880*300,
    // Normally one clock probe per process; existing claims refresh its sample.
    // Recovery probes are separated by >=30s. Price a whole day at that upper
    // bound plus 25 restarts, on top of the regular cadence, with 20% margin.
    clockProbesPerDay:2880+25,
    clockProbeBytes:Math.max(...frames.map(f=>f.clockProbe.bytes)),
    clockProbeBytesPerDay:Math.ceil((2880+25)*Math.max(...frames.map(f=>f.clockProbe.bytes))*1.2),
    note:'Add these allowances to scenarios; no production-frequency or billed-byte guarantee. Reserve use with no full polls has positive delta.'
  };
  metrics.dailyScenarios=(metrics.dailyScenarios as any[]).map(s=>({...s,
    includingAllAllowances:s.including20PercentMargin+(300+1500+80)*600+100000+864000+(metrics.allowances as any).clockProbeBytesPerDay
      +(Math.max(0,50980-3*s.polls)+100)*(s.mode==='legacy' ? (metrics.legacyAdmission as any).bytes : (metrics.strictAdmission as any).bytes-(metrics.oldAccounting as any).bytes)
  }));
  process.stdout.write(JSON.stringify(metrics,null,2)+'\n');
} finally {
  try {unlinkSync(baselinePath);}catch{}
  await pg.unsafe(`DROP SCHEMA IF EXISTS ${ns} CASCADE`);await pg.end();
  await new Promise<void>(resolve=>proxy.close(()=>resolve()));
}
