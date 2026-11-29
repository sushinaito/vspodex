import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,copyFileSync,mkdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {buildSchema} from './schema.mjs';
import {SUBTITLE_JOB_TABLE,SUBTITLE_JOB_TABLE_BEFORE,SUBTITLE_JOB_TABLE_AFTER,subtitleJobWaitingStatements,subtitleJobWaitingReadback} from './subtitle-job-waiting-schema.mjs';

// Failure modes, written before the module:
// - the rebuilt table differs from the old one in anything but the stage list
//   (a lost CHECK, default, key or STRICT) -> its stored definition equals the
//   builder's with only 'waiting' added, and the old checks still refuse;
// - rows are lost or changed by the copy -> every row reads back the same;
// - 'waiting' is still refused, or any other unknown stage is admitted;
// - a failure part-way leaves no table -> D1 runs the statements as one batch,
//   so a failing statement leaves the old table and its rows;
// - a second run breaks something -> it rebuilds with the same rows;
// - the CLI writes nothing (and exits 0) from a checkout path with a space or
//   non-ASCII characters, or through a symlinked directory (macOS /var) -> it
//   writes both files from such a path.
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const local=name=>{const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');return new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name}}]}),telemetry:{enabled:false}});};
const ROWS=[['youtube','aaaaaaaaaaa','queued',null,'2026-11-17T00:00:00.000000Z'],['youtube','bbbbbbbbbbb','asr',61,'2026-11-17T00:05:00.123456Z'],['twitch','tw000000001','translating',5,'2026-11-16T00:00:00.000000Z']];

test('the schema builder still makes the table the rebuild starts from',()=>{
 const built=buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements.find(s=>s.id==='public.subtitle_job_status');
 assert.equal(built.sql,SUBTITLE_JOB_TABLE_BEFORE);
 assert.equal(SUBTITLE_JOB_TABLE_AFTER,SUBTITLE_JOB_TABLE_BEFORE.replace("'queued', 'downloading'","'queued', 'waiting', 'downloading'"));
});

test('the rebuild keeps every row and check, admits waiting, and is atomic and repeatable',async()=>{
 const mf=local('subtitle-job-waiting');
 try{
  const d1=await mf.getD1Database('DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
  const insert=(row)=>d1.prepare(`INSERT INTO ${SUBTITLE_JOB_TABLE}(platform,platform_video_id,stage,pct,updated_at) VALUES(?,?,?,?,?)`).bind(...row);
  const rows=async()=>(await d1.prepare(`SELECT platform,platform_video_id,stage,pct,updated_at FROM ${SUBTITLE_JOB_TABLE} ORDER BY platform,platform_video_id`).raw());
  const stored=async()=>(await d1.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='${SUBTITLE_JOB_TABLE}'`).first()).sql;
  for(const row of ROWS)await insert(row).run();
  await assert.rejects(insert(['youtube','ccccccccccc','waiting',null,'2026-11-17T00:00:00.000000Z']).run(),/CHECK constraint failed/);
  const readback=async()=>await d1.prepare(subtitleJobWaitingReadback).first();
  assert.deepEqual(await readback(),{waiting:0,leftover:0,rows:3});

  // A failing statement in the same batch leaves the old table and rows.
  await assert.rejects(d1.batch([...subtitleJobWaitingStatements.map(s=>d1.prepare(s)),d1.prepare(`INSERT INTO ${SUBTITLE_JOB_TABLE}(platform,platform_video_id,stage) VALUES('youtube','ddddddddddd','bogus')`)]),/CHECK constraint failed/);
  assert.equal(await stored(),SUBTITLE_JOB_TABLE_BEFORE);
  assert.deepEqual(await rows(),[...ROWS].sort((a,b)=>(a[0]+a[1]).localeCompare(b[0]+b[1])));

  for(let run=1;run<=2;run++){
   await d1.batch(subtitleJobWaitingStatements.map(s=>d1.prepare(s)));
   assert.equal(await stored(),SUBTITLE_JOB_TABLE_AFTER,`run ${run}: only the stage list changed`);
   assert.deepEqual(await rows(),[...ROWS].sort((a,b)=>(a[0]+a[1]).localeCompare(b[0]+b[1])),`run ${run}: rows intact`);
  }
  await insert(['youtube','ccccccccccc','waiting',null,'2026-11-17T00:00:00.000000Z']).run();
  assert.deepEqual(await readback(),{waiting:1,leftover:0,rows:4});
  // Every old guard still holds.
  for(const [row,error] of [
   [['youtube','eeeeeeeeeee','published',null,'2026-11-17T00:00:00.000000Z'],/CHECK constraint failed/],
   [['youtube','eeeeeeeeeee','asr',101,'2026-11-17T00:00:00.000000Z'],/CHECK constraint failed/],
   [['youtube','eeeeeeeeeee','asr',1,'2026-11-17 00:00:00'],/CHECK constraint failed/],
   [['youtube','aaaaaaaaaaa','asr',1,'2026-11-17T00:00:00.000000Z'],/UNIQUE constraint failed/],
   [['youtube','eeeeeeeeeee','asr','one','2026-11-17T00:00:00.000000Z'],/cannot store TEXT value in INTEGER column/],
  ])await assert.rejects(insert(row).run(),error);
  const fresh=await d1.prepare(`INSERT INTO ${SUBTITLE_JOB_TABLE}(platform,platform_video_id,stage) VALUES('youtube','fffffffffff','queued') RETURNING updated_at`).first();
  assert.match(fresh.updated_at,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,'the default still writes the six-digit stamp');
 }finally{await mf.dispose();}
});

test('the CLI writes its SQL from a path with a space and Japanese characters',()=>{
 const base=mkdtempSync(join(tmpdir(),'job-waiting-')),dir=join(base,'a b 日本語');
 try{
  mkdirSync(dir);
  const script=join(dir,'subtitle-job-waiting-schema.mjs');
  copyFileSync(new URL('./subtitle-job-waiting-schema.mjs',import.meta.url),script);
  for(const [command,expected] of [['apply',subtitleJobWaitingStatements.join(';\n')],['readback',subtitleJobWaitingReadback]]){
   const out=join(dir,`${command}.sql`);
   execFileSync(process.execPath,[script,command,out]);
   assert.ok(existsSync(out),`${command} wrote its file`);
   assert.equal(readFileSync(out,'utf8'),expected+'\n');
  }
 }finally{rmSync(base,{recursive:true,force:true});}
});
