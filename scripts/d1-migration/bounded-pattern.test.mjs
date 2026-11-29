// D1 rejects any LIKE/GLOB pattern longer than 50 bytes (wildcards included).
// Plain SQLite and older local workerd did not enforce that limit (Miniflare with
// this repo's wrangler 4.141.0 does, checked 2026-10-13), so a long
// case-insensitive pattern could pass local tests and still fail in production. boundedIlikeSql keeps
// every pattern it emits within the limit and says whether its filter is exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const bytes=s=>Buffer.byteLength(s);

const corpus=['【VCR GTA】カジノ強盗 #ぶいすぽ','Morning chat #VSPO_Minecraft_Server','#vspominecraftserver','vcr gta day 3','VcR GtA','ＡＢＣ fullwidth #ＶＳＰＯ','no tag here',
 'Street Fighter 6 【Street Fighter League Pro-JP】','#EXTREMELYLONGHASHTAGFORTESTINGPATTERNLIMITS2026','#extremelylonghashtagfortestingpatternlimits2026 again','EXTREMELY LONG hashtag',
 '【おれあぽ】 雑談','ÉCOLE Café ÉTÉ','sigma ΣΑΣ','100% done_now','100X doneXnow','',
 'Live #AnExtraordinarilyLongCampaignHashtagThatGoesOnAndOn2026 today','#anextraordinarilylongcampaignhashtagthatgoesonandon2026','AnExtraordinarilyLong only',
 '【ストリートファイターリーグプロジェイピーセカンドシーズン】','ストリートファイター 雑談'];
const patterns=['%vcr%','%#vspo_minecraft_server%','%#extremelylonghashtagfortestingpatternlimits2026%','%v%c%r%g%t%a%','%s%t%r%e%e%t%f%i%g%h%t%e%r%l%e%a%g%u%e%p%r%o%j%p%',
 '%おれあぽ%','%école%','%ΑΣ%','%100\\% done\\_now%','%100% done_now%','vcr%','%',
 '%#anextraordinarilylongcampaignhashtagthatgoesonandon2026%','%ス%ト%リ%ー%ト%フ%ァ%イ%タ%ー%リ%ー%グ%プ%ロ%','%anextraordinarilylong%campaignhashtag%thatgoesonandon%2026%'];

test('bounded ILIKE filters stay within D1 pattern limits and match PostgreSQL',{timeout:180000},async t=>{
  const dir=mkdtempSync(tmpdir()+'/d1-bounded-pattern-');let mf,pg;
  try {
    const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {boundedIlikeSql,D1_PATTERN_BYTES} from './packages/db/src/d1/bounded-pattern.ts';"},bundle:true,write:false,format:'esm',platform:'node'});
    writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const {boundedIlikeSql,D1_PATTERN_BYTES}=await import(pathToFileURL(dir+'/runtime.mjs'));
    assert.equal(D1_PATTERN_BYTES,50);
    const {PGlite}=req('@electric-sql/pglite');pg=new PGlite();await pg.exec('CREATE TABLE t(v text)');
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'bounded-pattern',modules:true,script:'export default{fetch(){return new Response("x")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'bounded-pattern'}}]}),telemetry:{enabled:false}});
    const db=await mf.getD1Database('DB');
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
    await db.prepare('CREATE TABLE t(v TEXT)').run();
    for(const v of corpus){await pg.query('INSERT INTO t VALUES($1)',[v]);await db.prepare('INSERT INTO t VALUES(?)').bind(v).run();}
    const modes=new Set();
    for(const pattern of patterns) {
      const filter=boundedIlikeSql('v',pattern);modes.add(filter.mode);
      for(const [i,p] of filter.params.entries())if(filter.patternParams.includes(i))assert.ok(bytes(p)<=D1_PATTERN_BYTES,`${pattern}: pattern ${p} is ${bytes(p)} bytes`);
      const want=(await pg.query('SELECT v FROM t WHERE v ILIKE $1 ORDER BY v COLLATE "C"',[pattern])).rows.map(r=>r.v);
      const got=(await db.prepare(`SELECT v FROM t WHERE ${filter.sql} ORDER BY v`).bind(...filter.params).all()).results.map(r=>r.v);
      if(filter.exact)assert.deepEqual(got.sort(),want.sort(),`${pattern} (${filter.mode})`);
      else for(const v of want)assert.ok(got.includes(v),`${pattern} (${filter.mode}) must be a superset; missing ${v}`);
    }
    assert.ok(modes.has('glob')&&modes.has('folded-glob')&&modes.has('folded-contains')&&modes.has('folded-glob-pieces'),[...modes].join(','));
  } finally {await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});

// Every dynamic LIKE/GLOB in native code must be bounded; local workerd will not catch it.
const BOUNDED={
  'packages/db/src/d1/bounded-pattern.ts':'the helper itself; every pattern it emits is checked against D1_PATTERN_BYTES',
  'apps/web/lib/streams/d1-read-store.ts':'literal(): falls back to a bounded prefix plus an exact folded comparison above 50 bytes',
  'apps/web/lib/music/d1-performance-review-store.ts':'GLOB only for queries under 3 characters; readSongSearch serves the rest',
};
test('no native store builds an unbounded dynamic LIKE/GLOB pattern',async()=>{
  const {execFileSync}=await import('node:child_process');
  const out=execFileSync('git',['grep','-n','-E','(GLOB|LIKE)[[:space:]]*(\\?|\\$\\{)','--','packages/db/src/d1','apps/web/lib','apps/worker/src/lib'],{cwd:root,encoding:'utf8'});
  const native=out.trim().split('\n').filter(Boolean).map(l=>l.split(':')[0]).filter(f=>!/\.test\.|postgres/.test(f)&&(f.startsWith('packages/db/src/d1/')||/\/d1-[^/]*$/.test(f)||f.includes('/commands/d1-')));
  for(const file of new Set(native))assert.ok(BOUNDED[file],`${file} builds a dynamic LIKE/GLOB pattern; use boundedIlikeSql or add a justified entry here`);
});
