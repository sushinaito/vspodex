import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { streamViewerSnapshot } from './schema';

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw || !['localhost','127.0.0.1'].includes(new URL(raw).hostname)
  || new URL(raw).pathname !== '/tsukimi_pr_test') throw new Error('Disposable local test DB required');
const admin = postgres(raw,{max:1,prepare:false,onnotice:() => {}});
const peer = postgres(raw,{max:1,prepare:false,onnotice:() => {}});
const load = (file:string) => readFileSync(new URL(`../migrations/${file}`,import.meta.url),'utf8');
const migration = load('0075_drop_duplicate_viewer_snapshot_index.sql');
const apply = () => admin.begin(tx=>tx.unsafe(migration));
let created=false;
beforeAll(async() => {
  if ((await admin`SELECT to_regclass('public.stream') AS present`)[0]!.present) throw new Error('Existing stream table');
  await admin`CREATE TABLE public.stream(id uuid PRIMARY KEY)`;
  created=true;
});
beforeEach(async() => {
  await admin`DROP TABLE IF EXISTS public.stream_viewer_snapshot`;
  await admin`TRUNCATE public.stream`;
  await admin.unsafe(load('0029_stream_viewer_snapshot.sql'));
  await admin.unsafe(`INSERT INTO stream SELECT lpad(s::text,32,'0')::uuid FROM generate_series(1,20) s;
    INSERT INTO stream_viewer_snapshot SELECT id,timestamptz '2026-09-14 00:00:00+00'+n*interval '30 seconds',n
    FROM stream CROSS JOIN generate_series(1,1000) n;
    ANALYZE stream_viewer_snapshot`);
});
afterAll(async() => {
  await peer.end();
  if (created) await admin`DROP TABLE IF EXISTS public.stream_viewer_snapshot,public.stream`;
  await admin.end();
});
const chart = (bounded:boolean) => `WITH ranked AS (
  SELECT sampled_at,viewers,row_number() OVER(ORDER BY sampled_at) rn,count(*) OVER() total
  FROM stream_viewer_snapshot WHERE stream_id='00000000-0000-0000-0000-000000000001'
    AND sampled_at>='2026-09-14 00:50:00+00')
  SELECT sampled_at,viewers FROM ranked WHERE ${bounded
    ? 'total<=720 OR rn=1 OR FLOOR((rn-1)::numeric*719/GREATEST(1,total-1))>FLOOR((rn-2)::numeric*719/GREATEST(1,total-1))'
    : 'rn % GREATEST(1,(total/720)::int)=0'} ORDER BY sampled_at`;

it('replays removal idempotently, retains chart results and PK uniqueness, and matches schema',async() => {
  const before=[await admin.unsafe(chart(false)),await admin.unsafe(chart(true))];
  await apply(); await apply();
  expect((await admin`SELECT to_regclass('public.stream_viewer_snapshot_stream_idx') AS duplicate`)[0]!.duplicate).toBeNull();
  for (const [i,bounded] of [false,true].entries()) {
    expect(await admin.unsafe(chart(bounded))).toEqual(before[i]);
    expect(JSON.stringify(await admin.unsafe(`EXPLAIN ${chart(bounded)}`))).toContain('stream_viewer_snapshot_pkey');
  }
  await expect(admin`INSERT INTO stream_viewer_snapshot SELECT * FROM stream_viewer_snapshot LIMIT 1`).rejects.toMatchObject({code:'23505'});
  const config=getTableConfig(streamViewerSnapshot);
  expect(config.primaryKeys).toHaveLength(1);
  expect(config.indexes.some(i=>i.config.name==='stream_viewer_snapshot_stream_idx')).toBe(false);
});
it('rolls back promptly when a reader holds the table lock',async() => {
  await peer.begin(async tx=>{
    await tx`SELECT count(*) FROM public.stream_viewer_snapshot`;
    await expect(apply()).rejects.toMatchObject({code:'55P03'});
  });
  expect((await admin`SELECT indisvalid FROM pg_index WHERE indexrelid='public.stream_viewer_snapshot_stream_idx'::regclass`)[0]!.indisvalid).toBe(true);
  await apply();
});
it('refuses removal when the primary key is missing',async() => {
  await admin`ALTER TABLE public.stream_viewer_snapshot DROP CONSTRAINT stream_viewer_snapshot_pkey`;
  await expect(apply()).rejects.toThrow('no longer duplicates a valid primary key');
  expect((await admin`SELECT to_regclass('public.stream_viewer_snapshot_stream_idx') AS duplicate`)[0]!.duplicate).not.toBeNull();
});
it('refuses removal if the secondary definition has changed',async() => {
  await admin`DROP INDEX public.stream_viewer_snapshot_stream_idx`;
  await admin`CREATE INDEX stream_viewer_snapshot_stream_idx ON public.stream_viewer_snapshot(sampled_at,stream_id)`;
  await expect(apply()).rejects.toThrow('no longer duplicates a valid primary key');
});
