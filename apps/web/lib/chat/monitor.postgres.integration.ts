import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const routing = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: routing.getDb }));
import { getStreamMonitorSeries } from './queries';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('Explicit TSUKIMI_TEST_DATABASE_URL is required.');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) {
  throw new Error('Refusing non-isolated test database.');
}
const ns = `monitor_${randomUUID().replaceAll('-', '')}`;
const pg = postgres(rawUrl, { max: 1, prepare: false, ssl: false,
  connection: { search_path: ns, statement_timeout: 5000 } });
const streamId = randomUUID();
const start = new Date('2026-09-01T00:00:00Z');
const executed = vi.fn();

beforeAll(async () => {
  await pg.unsafe(`CREATE SCHEMA ${ns}`);
  await pg.unsafe(`CREATE TABLE chat_event (stream_id uuid, event_type text, ts_offset_seconds int, ts_emitted timestamptz);
    CREATE TABLE stream_viewer_snapshot (stream_id uuid, sampled_at timestamptz, viewers int,
      PRIMARY KEY(stream_id, sampled_at));
    CREATE TABLE stream_viewer_rollup(stream_id uuid,bucket_start timestamptz,
      first_at timestamptz,first_viewers int,last_at timestamptz,last_viewers int,
      min_at timestamptz,min_viewers int,max_at timestamptz,max_viewers int);`);
  routing.getDb.mockReturnValue(drizzle(pg, { logger: { logQuery: executed } }));
});
afterEach(() => { invalidatePublicReads(); vi.unstubAllEnvs(); });
afterAll(async () => { await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`); await pg.end(); });

async function seed(n: number) {
  await pg`DELETE FROM stream_viewer_snapshot`;
  await pg`DELETE FROM stream_viewer_rollup`;
  await pg`INSERT INTO stream_viewer_snapshot SELECT ${streamId}::uuid,
    ${start.toISOString()}::timestamptz + g * INTERVAL '30 seconds', g
    FROM generate_series(0, ${n - 1}) g`;
}

describe('opt-in monitor bounds on real PostgreSQL', () => {
  it('reuses both completed SQL reads with canonical date keys and refreshes after invalidation', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1');
    await seed(21); executed.mockClear();
    const end = new Date(start.getTime() + 3600_000);
    const first = await getStreamMonitorSeries(streamId, start, end);
    const hit = await getStreamMonitorSeries(streamId, start.toISOString(), end.toISOString());
    expect(hit).toEqual(first);
    expect(executed).toHaveBeenCalledTimes(2);
    await seed(22);
    expect((await getStreamMonitorSeries(streamId, start, end))!.viewerSamples).toHaveLength(21);
    invalidatePublicReads('streams');
    expect((await getStreamMonitorSeries(streamId, start, end))!.viewerSamples).toHaveLength(22);
    expect(executed).toHaveBeenCalledTimes(4);
    await getStreamMonitorSeries(streamId, start, new Date(end.getTime() + 1000));
    expect(executed).toHaveBeenCalledTimes(6);
  });

  it.each(['0', '1'])('does not mark a partial viewer-table failure fresh and recovers, cache=%s', async (cache) => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', cache);
    await seed(21); executed.mockClear();
    const end = new Date(start.getTime() + 3600_000);
    await pg`ALTER TABLE stream_viewer_snapshot RENAME TO unavailable_viewers`;
    try {
      const partial = await getStreamMonitorSeries(streamId, start, end);
      expect(partial!.viewerSamples).toEqual([]);
      expect(partial).not.toHaveProperty('fetchedAtMs');
    } finally { await pg`ALTER TABLE unavailable_viewers RENAME TO stream_viewer_snapshot`; }
    expect((await getStreamMonitorSeries(streamId, start, end))!.viewerSamples).toHaveLength(21);
    expect(executed).toHaveBeenCalledTimes(4);
  });

  it.each([0, 1, 719, 720, 721, 1439, 1440, 2159, 2160])('bounds %i samples and retains both endpoints', async (n) => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    await seed(n);
    const before = Date.now();
    const result = await getStreamMonitorSeries(streamId, start, new Date(start.getTime() + Math.max(1, n) * 30_000));
    expect(result).not.toBeNull();
    expect(result!.fetchedAtMs).toBeGreaterThanOrEqual(before);
    expect(result!.fetchedAtMs).toBeLessThanOrEqual(Date.now());
    expect(result!.viewerSamples).toHaveLength(Math.min(n, 720));
    if (n > 0) {
      expect(result!.viewerSamples[0]!.viewers).toBe(0);
      expect(result!.viewerSamples.at(-1)!.viewers).toBe(n - 1);
    }
    const times = result!.viewerSamples.map((r) => r.offsetSeconds);
    expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
  });

  it('bounds a 72-hour chart and preserves the paid-event total', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    await pg`INSERT INTO chat_event VALUES (${streamId}::uuid, 'superchat', 0, ${start.toISOString()}),
      (${streamId}::uuid, 'super_sticker', 259199, ${start.toISOString()}),
      (${streamId}::uuid, 'pinned', 259200, ${start.toISOString()}),
      (${streamId}::uuid, 'moderator', 1, ${start.toISOString()})`;
    const result = await getStreamMonitorSeries(streamId, start, new Date(start.getTime() + 72 * 3600_000));
    expect(result!.buckets).toHaveLength(360);
    expect(result!.buckets.reduce((n, b) => n + b.scCount, 0)).toBe(3);
  });

  it('restores baseline cardinality and omits freshness when disabled', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '0');
    await seed(1439);
    const result = await getStreamMonitorSeries(streamId, start, new Date(start.getTime() + 72 * 3600_000));
    expect(result!.viewerSamples).toHaveLength(1439);
    expect(result!.buckets).toHaveLength(864);
    expect(result).not.toHaveProperty('fetchedAtMs');
  });
});


describe('historical summaries and exact recording gaps', () => {
  it('combines raw and rollup extrema/endpoints without inventing samples or losing peaks',async()=>{
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED','1'); await seed(0);
    await pg`INSERT INTO stream_viewer_rollup VALUES(${streamId}::uuid,${start.toISOString()}::timestamptz,
      ${start.toISOString()}::timestamptz,10,${start.toISOString()}::timestamptz+interval '4 minutes',20,
      ${start.toISOString()}::timestamptz+interval '1 minute',5,${start.toISOString()}::timestamptz+interval '2 minutes',100)`;
    await pg`INSERT INTO stream_viewer_snapshot VALUES(${streamId}::uuid,${start.toISOString()}::timestamptz+interval '30 minutes',30)`;
    const result=await getStreamMonitorSeries(streamId,start,new Date(start.getTime()+3600_000));
    expect(result!.viewerSamples).toEqual([
      {offsetSeconds:0,viewers:10},{offsetSeconds:60,viewers:5},
      {offsetSeconds:120,viewers:100},{offsetSeconds:240,viewers:20},
      {offsetSeconds:1800,viewers:30,breakBefore:true}]);
  });
  it('preserves an interior peak within the response cap and never mistakes decimation for an outage',async()=>{
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED','1');await seed(20000);
    await pg`UPDATE stream_viewer_snapshot SET viewers=1000000 WHERE sampled_at=${start.toISOString()}::timestamptz+interval '30 seconds'`;
    const result=await getStreamMonitorSeries(streamId,start,new Date(start.getTime()+20000*30000));
    expect(result!.viewerSamples).toHaveLength(720);expect(Math.max(...result!.viewerSamples.map(s=>s.viewers))).toBe(1000000);
    expect(result!.viewerSamples.some(s=>s.breakBefore)).toBe(false);
    expect(result!.viewerSamples[0]!.offsetSeconds).toBe(0);expect(result!.viewerSamples.at(-1)!.offsetSeconds).toBe(19999*30);
  });
});

it('keeps exact endpoints of two gaps and the short observed interval between them',async()=>{
 vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED','1');await seed(20000);
 await pg`DELETE FROM stream_viewer_snapshot WHERE stream_id=${streamId}::uuid AND
 ((sampled_at>${start.toISOString()}::timestamptz+interval '30270 seconds' AND sampled_at<${start.toISOString()}::timestamptz+interval '31200 seconds') OR
 (sampled_at>${start.toISOString()}::timestamptz+interval '31230 seconds' AND sampled_at<${start.toISOString()}::timestamptz+interval '32160 seconds'))`;
 const result=await getStreamMonitorSeries(streamId,start,new Date(start.getTime()+20000*30000));
 const samples=result!.viewerSamples;
 const bridges=samples.flatMap((point,i)=>point.breakBefore?[[samples[i-1]!.offsetSeconds,point.offsetSeconds]]:[]);
 expect(bridges).toEqual([[30270,31200],[31230,32160]]);
 expect(samples.filter(s=>s.offsetSeconds>=31200&&s.offsetSeconds<=31230).map(s=>s.offsetSeconds)).toEqual([31200,31230]);
 expect(samples).toHaveLength(720);
});
it('refuses a misleading chart if mandatory recording boundaries exceed the point budget',async()=>{
 vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED','1');await seed(0);
 await pg`INSERT INTO stream_viewer_snapshot SELECT ${streamId}::uuid,${start.toISOString()}::timestamptz+n*interval '11 minutes',n FROM generate_series(0,999)n`;
 const result=await getStreamMonitorSeries(streamId,start,new Date(start.getTime()+1000*660000));
 expect(result!.viewerSamples).toEqual([]);expect(result!.viewerHistoryFragmented).toBe(true);expect(result!.hasViewerSeries).toBe(false);
});

it.each([undefined,'0','1'])('bounds highly fragmented history with quota flag %s',async flag=>{
 if(flag===undefined)Reflect.deleteProperty(process.env,'WEB_QUOTA_SAVINGS_ENABLED');
 else vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED',flag);
 await seed(0);
 await pg`INSERT INTO stream_viewer_snapshot SELECT ${streamId}::uuid,${start.toISOString()}::timestamptz+n*interval '11 minutes',n FROM generate_series(0,9999)n`;
 const result=await getStreamMonitorSeries(streamId,start,new Date(start.getTime()+10000*660000));
 expect(result!.viewerSamples).toEqual([]);expect(result!.viewerHistoryFragmented).toBe(true);expect(result!.hasViewerSeries).toBe(false);
});
