import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createRequire} from 'node:module';import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./application-catalog.json',import.meta.url)));const {PGlite}=createRequire(new URL('../../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');const NOW='2026-09-29T15:00:00Z';
const names=['channel','channel_platform_link','stream','external_streamer','external_stream','stream_collaborator','clip_channel','clip_video','youtube_status_control','youtube_status_frame','youtube_admission_day','youtube_quota_usage','youtube_comments_budget','watch_youtube_status_budget','youtube_live_refresh_budget','external_refresh_viewer_budget','reverse_collaborator_budget','external_live_control'];
const q=s=>'"'+s.replaceAll('"','""')+'"';
const functions=['youtube_charge_dates','admit_youtube_request','youtube_accounted_units','youtube_legacy_dispatch_allowed','lock_youtube_admission','claim_watch_youtube_status_feature','claim_watch_youtube_status_v2','claim_watch_youtube_video_status_feature','claim_watch_youtube_video_status_v2','reserve_youtube_comments_feature','reserve_youtube_comments_v2','reserve_reverse_collaborator','reserve_reverse_collaborator_feature','reserve_reverse_collaborator_v2'];
async function oracle(){const pg=new PGlite();try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
    const defs=table.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
    for(const c of table.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(q).join(',')})`);
    await pg.exec(`CREATE TABLE ${q(table.name)} (${defs.join(',')})`);
    for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  await pg.exec(`CREATE TABLE test_clock(t timestamptz);INSERT INTO test_clock VALUES('${NOW}');CREATE FUNCTION test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM test_clock'`);
  const install=async(file,name)=>{const migration=readFileSync(root+'packages/db/migrations/'+file,'utf8');const body=migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?AS (\\$\\w*\\$)[\\s\\S]*?\\1;'))?.[0];assert.ok(body,name);await pg.exec(body.replaceAll('clock_timestamp()','test_now()').replaceAll(/\bnow\(\)/g,'test_now()').replaceAll(/\bcurrent_date\b/gi,"(test_now() AT TIME ZONE 'UTC')::date"));};
  await pg.exec('ALTER TABLE youtube_admission_day ADD COLUMN IF NOT EXISTS comments integer NOT NULL DEFAULT 0 CHECK(comments BETWEEN 0 AND 300 AND comments<=ordinary)');
  await install('0084_external_refresh_viewer_budget.sql','reserve_external_refresh');for(const name of functions)await install(['admit_youtube_request','reserve_youtube_comments_feature','reserve_youtube_comments_v2'].includes(name)?'0103_youtube_comments_reserve.sql':'0097_youtube_status_admission.sql',name);
  // Production order: 0116 replaces the 0097 host claim (rejected mentions are skipped).
  await install('0116_status_claim_rejected_mentions.sql','claim_watch_youtube_status_feature');
  return pg;
}catch(e){await pg.close();throw e;}}

export {oracle};
