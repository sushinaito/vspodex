import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
const routing = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('@tsukimi/db', async original => ({ ...await original<object>(), getDb:routing.getDb }));
import { searchClips } from './queries';
import { usesClipMatchBranches } from './clip-matches';

const rawUrl=process.env.TSUKIMI_TEST_DATABASE_URL;
if(!rawUrl) throw Error('TSUKIMI_TEST_DATABASE_URL required');
const url=new URL(rawUrl);
if(!['postgres:','postgresql:'].includes(url.protocol) || !['127.0.0.1','localhost'].includes(url.hostname)
  || url.pathname!=='/tsukimi_pr_test' || url.search || url.hash) throw Error('Refusing non-isolated database');
const ns=`clip_search_${randomUUID().replaceAll('-','')}`;
const pg=postgres(rawUrl,{max:1,prepare:false,ssl:false,connection:{search_path:`${ns},public`,statement_timeout:5000}});
const logged=vi.fn();
const c1=randomUUID(),c2=randomUUID(),c3=randomUUID(),t1=randomUUID(),t2=randomUUID();
const ids=Array.from({length:9},()=>randomUUID());
let created=false;
beforeAll(async()=>{
  await pg.unsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  await pg.unsafe(`CREATE SCHEMA ${ns}`);created=true;
  await pg.unsafe(`CREATE TABLE clip_channel(id uuid PRIMARY KEY,display_name text,avatar_url text,review_status text);
    CREATE TABLE clip_video(id uuid PRIMARY KEY,clip_channel_id uuid,platform_video_id text,title text,thumbnail_url text,
      duration_seconds int,is_short boolean,published_at timestamptz,status text);
    CREATE TABLE clip_video_talent(clip_video_id uuid,channel_id uuid,published_at timestamptz,PRIMARY KEY(clip_video_id,channel_id));
    CREATE INDEX clip_video_channel_idx ON clip_video(clip_channel_id,published_at DESC);
    CREATE INDEX clip_video_talent_channel_idx ON clip_video_talent(channel_id,published_at DESC);`);
  await pg`INSERT INTO clip_channel VALUES(${c1},'Ordinary clips',null,'approved'),(${c2},'Nimbus clips',null,'approved'),(${c3},'Nimbus unapproved',null,'pending')`;
  const titles=['Nimbus 藍沢エマ','clipper-only','talent-only','Nimbus hidden','Nimbus pending','literal %_\\ title','藍沢エマ 雑談','RareNimbus','ぶいすぽ'];
  for(let i=0;i<ids.length;i++) await pg`INSERT INTO clip_video VALUES(${ids[i]!},${i===1?c2:i===4?c3:c1},${String(i)},${titles[i]!},'https://example.test/thumb',30,false,${i===2?null:'2026-09-01T00:00:00Z'},${i===3?'hidden':'visible'})`;
  await pg`INSERT INTO clip_video_talent(clip_video_id,channel_id) VALUES(${ids[0]!},${t1}),(${ids[0]!},${t2}),(${ids[2]!},${t1}),(${ids[3]!},${t1}),(${ids[4]!},${t1})`;
  await pg`INSERT INTO clip_video SELECT md5('filler-'||g)::uuid,${c1},'filler-'||g,repeat('ordinary game filler ',8)||g,null,60,false,'2026-08-01'::timestamptz,'visible' FROM generate_series(1,8000) g`;
  await pg`INSERT INTO clip_video_talent(clip_video_id,channel_id,published_at) SELECT id,md5('talent-'||id)::uuid,published_at FROM clip_video WHERE platform_video_id LIKE 'filler-%'`;
  await pg.unsafe('CREATE INDEX clip_video_title_trgm_idx ON clip_video USING gin(title gin_trgm_ops); ANALYZE clip_video; ANALYZE clip_channel; ANALYZE clip_video_talent');
  routing.getDb.mockReturnValue(drizzle(pg,{logger:{logQuery:logged}}));
});
afterAll(async()=>{if(created)await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`);await pg.end();});
const like=(q:string)=>`%${q.replace(/[\\%_]/g,c=>`\\${c}`)}%`;
async function reference(q:string,talents:string[]) {
  return pg.unsafe(`SELECT v.id FROM clip_video v JOIN clip_channel c ON c.id=v.clip_channel_id
    WHERE v.status='visible' AND c.review_status='approved' AND
    (v.title ILIKE $1 OR v.title % $2 OR c.display_name ILIKE $1 OR EXISTS
      (SELECT 1 FROM clip_video_talent t WHERE t.clip_video_id=v.id AND t.channel_id IN
        (SELECT value::uuid FROM jsonb_array_elements_text($3::text::jsonb))))
    ORDER BY v.published_at DESC,v.id DESC`,[like(q),q,JSON.stringify(talents)]);
}
describe('clip search branch equivalence on PostgreSQL',()=>{
  it.each(['Nimbus','藍沢エマ','雑談','a','zzzznohit91377','%','_','\\','ぶいすぽ'])('preserves exact results, totals, visibility and pages for %s',async q=>{
    const talents=['Nimbus','藍沢エマ','ぶいすぽ'].includes(q)?[t1,t2,t1]:[];
    const expected=(await reference(q,talents)).map(r=>r.id);
    for(const offset of [0,2,100000]){
      logged.mockClear();
      const actual=await searchClips(q,talents,{limit:2,offset});
      expect(actual.rows.map(r=>r.id)).toEqual(expected.slice(offset,offset+2));
      expect(actual.total).toBe(expected.length);
      expect(actual.hasNext).toBe(offset+2<expected.length);
      expect(logged).toHaveBeenCalledTimes(actual.rows.length===0 && offset>0?2:1);
      expect(new Set(actual.rows.map(r=>r.id)).size).toBe(actual.rows.length);
      expect(actual.rows.map(r=>r.id)).not.toContain(ids[3]);
      expect(actual.rows.map(r=>r.id)).not.toContain(ids[4]);
    }
  });
  it('preserves narrow card projections and uses the existing title index for selective terms',async()=>{
    logged.mockClear();const result=await searchClips('RareNimbus',[],{limit:24,offset:0});
    expect(result.rows.map(r=>r.id)).toContain(ids[7]);
    expect(Object.keys(result.rows[0]!).sort()).toEqual(['total','id','platformVideoId','title','thumbnailUrl','durationSeconds','isShort','publishedAt','clipChannelId','clipChannelName','clipChannelAvatarUrl'].sort());
    const [query,params]=logged.mock.calls[0]!;
    const plan=await pg.unsafe('EXPLAIN (ANALYZE, FORMAT JSON) '+query,params);
    expect(JSON.stringify(plan)).toContain('clip_video_title_trgm_idx');
  });
  it.each(['literal %','literal _','literal \\'])('escapes branch-eligible literals for %s',async q=>{
    expect(usesClipMatchBranches(q)).toBe(true);
    const actualId=randomUUID(),decoyId=randomUUID();
    // Disable fuzzy matches for this case so they cannot mask an escaping bug.
    await pg.unsafe("SET pg_trgm.similarity_threshold=1");
    try {
      await pg`INSERT INTO clip_video(id,clip_channel_id,platform_video_id,title,published_at,status) VALUES
        (${actualId},${c1},'literal-positive',${q+' exact'},now(),'visible'),
        (${decoyId},${c1},'literal-decoy',${q.replace(/[\\%_]/g,'X')+' exact'},now(),'visible')`;
      const expected=(await reference(q,[])).map(r=>r.id);
      const result=await searchClips(q,[],{limit:24,offset:0});
      expect(result.rows.map(r=>r.id)).toEqual(expected);
      expect(result.rows.map(r=>r.id)).toContain(actualId);
      expect(result.rows.map(r=>r.id)).not.toContain(decoyId);
    } finally {await pg.unsafe('RESET pg_trgm.similarity_threshold');await pg`DELETE FROM clip_video WHERE id IN(${actualId},${decoyId})`;}
  });
  it('preserves a trigram-only title match and plans the real talent index',async()=>{
    const fuzzyId=randomUUID();const q='RareNimbuz';
    await pg`INSERT INTO clip_video(id,clip_channel_id,platform_video_id,title,published_at,status) VALUES(${fuzzyId},${c1},'fuzzy-only','RareNimbus',now(),'visible')`;
    try {
      const [proof]=await pg`SELECT title ILIKE ${like(q)} AS substring,title % ${q} AS fuzzy FROM clip_video WHERE id=${fuzzyId}`;
      expect(proof).toEqual({substring:false,fuzzy:true});
      expect((await searchClips(q,[],{limit:24,offset:0})).rows.map(r=>r.id)).toContain(fuzzyId);
      logged.mockClear();await searchClips('zzzznohit91377',[t1],{limit:24,offset:0});
      const [query,params]=logged.mock.calls[0]!;
      const plan=await pg.unsafe('EXPLAIN (ANALYZE, FORMAT JSON) '+query,params);
      expect(JSON.stringify(plan)).toContain('clip_video_talent_channel_idx');
    } finally {await pg`DELETE FROM clip_video WHERE id=${fuzzyId}`;}
  });
  it('keeps original scan shape for short terms and broad group aliases',()=>{
    expect(usesClipMatchBranches('a')).toBe(false);expect(usesClipMatchBranches('雑談')).toBe(false);
    expect(usesClipMatchBranches('ぶいすぽ')).toBe(false);expect(usesClipMatchBranches('VSPO')).toBe(false);
    expect(usesClipMatchBranches('VALORANT')).toBe(true);expect(usesClipMatchBranches('藍沢エマ')).toBe(true);
  });
});
