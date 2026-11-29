import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import postgres from 'postgres';
import {test,expect} from 'vitest';
test('two sessions cannot rewind midnight budget with an older transaction day',async()=>{
 const url=process.env.TSUKIMI_TEST_DATABASE_URL;
 if(!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/tsukimi_pr_test')throw Error('Disposable PostgreSQL required');
 const pg=postgres(url,{max:1,onnotice:()=>{}}),peer=postgres(url,{max:1,onnotice:()=>{}}),ns=`subtitle_day_${randomUUID().replaceAll('-','')}`;
 const migration=readFileSync(new URL('../migrations/0090_subtitle_payload_objects.sql',import.meta.url),'utf8');
 // Only the clock expression is replaced in this isolated test schema. Each
 // session pins its admission day so the real SQL conflict path can reproduce
 // an old transaction arriving after a newer day without waiting for midnight.
 const body=migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION public.reserve_subtitle_feedback_download'),migration.indexOf('REVOKE ALL ON FUNCTION public.reserve_subtitle_feedback_download'))
   .replaceAll('public.',`${ns}.`).replace("(now() AT TIME ZONE 'UTC')::date","current_setting('tsukimi_test.utc_day')::date");
 try {
  await pg.unsafe(`CREATE SCHEMA ${ns};CREATE TABLE ${ns}.subtitle_feedback_download_budget(singleton boolean PRIMARY KEY,day date,bytes integer CHECK(bytes BETWEEN 0 AND 8388608));${body}`);
  await peer.unsafe("SET tsukimi_test.utc_day='2026-09-20'");
  const reserve=(db:postgres.Sql|postgres.TransactionSql,n:number)=>db.unsafe(`SELECT ${ns}.reserve_subtitle_feedback_download($1) AS allowed`,[n]);
  await pg.begin(async tx=>{
   await tx.unsafe("SET LOCAL tsukimi_test.utc_day='2026-09-19'");
   expect((await reserve(peer,8388608))[0]?.allowed).toBe(true);
   expect((await reserve(tx,200))[0]?.allowed).toBe(false);
  });
  expect((await reserve(peer,2))[0]?.allowed).toBe(false);
  expect((await pg.unsafe(`SELECT day::text,bytes FROM ${ns}.subtitle_feedback_download_budget`))[0]).toEqual({day:'2026-09-20',bytes:8388608});
 }finally{await pg.unsafe(`DROP SCHEMA IF EXISTS ${ns} CASCADE`);await pg.end();await peer.end();}
});
