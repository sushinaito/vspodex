import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { readYouTubeQuotaBudget } from '@tsukimi/db';
import { selectPollCandidates } from './poll-selection';

const { PGlite }=createRequire(new URL('../../../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const pg=new PGlite(),dialect=new PgDialect();
const db={execute:async(statement:SQL)=>{const q=dialect.sqlToQuery(statement);return (await pg.query(q.sql,q.params)).rows;}};

beforeAll(async()=>{
  await pg.exec(`CREATE TABLE channel(id text PRIMARY KEY,is_active boolean,review_status text);
    CREATE TABLE channel_platform_link(id text PRIMARY KEY,channel_id text,platform text,
    platform_channel_id text,last_polled_at timestamptz,poll_interval_seconds integer);
    CREATE TABLE youtube_status_control(id boolean PRIMARY KEY,strict_since date);
    CREATE TABLE youtube_admission_day(usage_date date PRIMARY KEY,ordinary integer,status integer,comments integer);
    CREATE TABLE youtube_quota_usage(usage_date date,units_used integer);`);
  const migration=readFileSync(new URL('../../../../packages/db/migrations/0097_youtube_status_admission.sql',import.meta.url),'utf8');
  await pg.exec(migration.match(/CREATE OR REPLACE FUNCTION public.youtube_accounted_units[\s\S]*?\$\$;/)![0]);
});
beforeEach(async()=>{
  await pg.exec(`TRUNCATE channel,channel_platform_link,youtube_status_control,youtube_admission_day,youtube_quota_usage;
    INSERT INTO youtube_status_control VALUES(true,'2026-09-25');
    INSERT INTO youtube_admission_day VALUES('2026-09-26',50980,280,300);
    INSERT INTO channel VALUES('approved',true,'approved'),('pending',true,'pending'),('inactive',false,'approved');
    INSERT INTO channel_platform_link SELECT 'yt'||lpad(n::text,2,'0'),'approved','youtube','owner'||n,
      now()-interval '1 hour',300 FROM generate_series(0,11)n;
    INSERT INTO channel_platform_link SELECT 'tw'||n,'approved','twitch','twitch'||n,
      now()-interval '30 minutes',300 FROM generate_series(0,4)n;
    INSERT INTO channel_platform_link VALUES ('pending','pending','youtube','pending',NULL,300),
      ('inactive','inactive','youtube','inactive',NULL,300),('fresh','approved','youtube','fresh',now(),300);`);
});
afterAll(async()=>{await pg.close();});

it('reads background spend separately from the status reserve in one real statement',async()=>{
  expect(await readYouTubeQuotaBudget(db,'2026-09-26')).toEqual({unitsUsed:51260,backgroundUnitsUsed:50680});
  expect(await readYouTubeQuotaBudget(db,'2026-09-27')).toEqual({unitsUsed:0,backgroundUnitsUsed:0});
  await pg.exec("UPDATE youtube_status_control SET strict_since=NULL; INSERT INTO youtube_quota_usage VALUES('2026-09-26',48123)");
  expect(await readYouTubeQuotaBudget(db,'2026-09-26')).toEqual({unitsUsed:48123,backgroundUnitsUsed:48123});
  await pg.exec('TRUNCATE youtube_status_control');
  expect(await readYouTubeQuotaBudget(db,'2026-09-26')).toEqual({unitsUsed:Infinity,backgroundUnitsUsed:Infinity});
});
it('caps YouTube, retains Twitch, excludes unapproved/fresh links and does not stamp deferred polls',async()=>{
  const before=await pg.query("SELECT id,last_polled_at FROM channel_platform_link ORDER BY id");
  const rows=await selectPollCandidates(db,{batch:8,youtubeLimit:2});
  expect(rows.map(r=>r.link_id)).toEqual(['yt00','yt01','tw0','tw1','tw2','tw3','tw4']);
  expect((await pg.query("SELECT id,last_polled_at FROM channel_platform_link ORDER BY id")).rows).toEqual(before.rows);
  expect((await selectPollCandidates(db,{batch:8,youtubeLimit:0})).map(r=>r.link_id)).toEqual(['tw0','tw1','tw2','tw3','tw4']);
});
it('advances the oldest-due queue while keeping the existing total batch bound',async()=>{
  await pg.exec("UPDATE channel_platform_link SET last_polled_at=now() WHERE id IN('yt00','yt01')");
  expect((await selectPollCandidates(db,{batch:8,youtubeLimit:2})).filter(r=>r.platform==='youtube').map(r=>r.link_id)).toEqual(['yt02','yt03']);
  expect(await selectPollCandidates(db,{batch:8,youtubeLimit:8})).toHaveLength(8);
});
