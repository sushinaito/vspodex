import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {prepareSearchIndexDocument,searchExperimentSchema,writeSearchExperiment,probeSearchExperiment} from './search-index-experiment.mjs';
import * as experiment from './search-index-experiment.mjs';
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
test('search index experiment preserves literal/pg_trgm candidate completeness in real local D1',{timeout:120000},async t=>{
 const {PGlite}=req('@electric-sql/pglite'),{pg_trgm}=req('@electric-sql/pglite/contrib/pg_trgm');const pg=new PGlite({extensions:{pg_trgm}});const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');let mf;
 try{await pg.exec('CREATE EXTENSION pg_trgm;CREATE TABLE doc(id integer PRIMARY KEY,title text)');
  const titles=['配信 日本語 #イベント 123','配信 日本語 #イベント 456','ハロー猫汰つな Apex Legends','HelloWorld Live 100%_\\','İSTANBUL ΣΟΣΣ','ＦＵＬＬＷＩＤＴＨ','A.B 中-文 😺😸😹','a\"b c[d]e *???','abcd','ABCD!!!','abcefgx','abcefgxx','', 'abcdefghi rare めずらしい',...Array.from({length:100},(_,i)=>'【Apex Legends】雑談 配信 日本語 '+i)];
  for(let id=0;id<titles.length;id++)await pg.query('INSERT INTO doc VALUES($1,$2)',[id+1,titles[id]]);
  for(const mode of ['btree','fts'])for(const widths of [[3],[1,2,3]])await t.test(mode+'/'+widths.join(','),async()=>{
   await mf?.dispose();mf=null;
   mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'search-experiment',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'search-experiment'}}]}),telemetry:{enabled:false}});const db=await mf.getD1Database('DB');
   for(const sql of searchExperimentSchema(mode))await db.prepare(sql).run();
   await writeSearchExperiment(db,mode,titles.map((title,i)=>prepareSearchIndexDocument(i+1,title,widths)));
   for(const q of ['配信','日本語','イベント 123','猫汰','apex','100%_\\','İstanbul','Σοσς','ｆｕｌｌ','A.B','中-文','😸😹','a\"b','c[d]e','*???','abcd','rare','', '不存在']){
    const like='%'+q.replace(/[\\%_]/g,c=>'\\'+c)+'%';const expected=(await pg.query('SELECT id FROM doc WHERE title ILIKE $1 OR title % $2 ORDER BY id',[like,q])).rows.map(r=>r.id);
    const actual=await probeSearchExperiment(db,mode,q,{widths,budget:20000});assert.equal(actual.overflow,false,q);assert.deepEqual(actual.ids,expected,q);
   }
   const low=await probeSearchExperiment(db,mode,'配信',{widths,budget:1});assert.equal(low.overflow,true);assert.deepEqual(low.ids,[],'no partial results on overflow');
   const absent=await probeSearchExperiment(db,mode,'完全に存在しない検索語',{widths,budget:20000});assert.deepEqual(absent.ids,[]);assert.ok(absent.reads<100,'absent indexed term must not scan all '+titles.length+' documents: '+absent.reads);
   const updated='変更済み UNIQUE++';await writeSearchExperiment(db,mode,[prepareSearchIndexDocument(1,updated,widths)]);assert.deepEqual((await probeSearchExperiment(db,mode,'イベント 123',{widths,budget:20000})).ids,[]);assert.deepEqual((await probeSearchExperiment(db,mode,'UNIQUE++',{widths,budget:20000})).ids,[1]);
   await db.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON doc WHEN NEW.title='fail' BEGIN SELECT RAISE(ABORT,'fixture fail');END").run();await assert.rejects(writeSearchExperiment(db,mode,[prepareSearchIndexDocument(1,'fail',widths)]));assert.deepEqual((await probeSearchExperiment(db,mode,'UNIQUE++',{widths,budget:20000})).ids,[1],'failed atomic update preserves prior index');
   await mf.dispose();mf=null;
  });
  await t.test('SQL triggers maintain exact tokens on direct inserts, updates and deletes',async()=>{
   mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'search-trigger',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'search-trigger'}}]}),telemetry:{enabled:false}});const db=await mf.getD1Database('DB');
   for(const sql of experiment.searchSqlMaintenanceSchema?.()??searchExperimentSchema('fts'))await db.prepare(sql).run();
   for(let i=0;i<titles.length;i++)await db.prepare('INSERT INTO source(id,title)VALUES(?,?)').bind(i+1,titles[i]).run();
   const docs=(await db.prepare('SELECT d.*,p.literals,p.trigrams FROM doc d JOIN posting p ON p.rowid=d.id ORDER BY d.id').all()).results;
   for(const row of docs){const expected=prepareSearchIndexDocument(row.id,titles[row.id-1]);assert.equal(row.folded,expected.folded);assert.deepEqual(row.literals.split(' ').filter(Boolean).sort(),expected.literal);assert.deepEqual(row.trigrams.split(' ').filter(Boolean).sort(),expected.trigrams.map(x=>'t'+expected.count+'x'+x.slice(1)).sort());const source=(await pg.query('SELECT show_trgm(title) tokens,lower(title) folded FROM doc WHERE id=$1',[row.id])).rows[0];assert.equal(row.folded,source.folded);assert.deepEqual(row.trigrams.split(' ').filter(Boolean).map(x=>x.split('x')[1]).sort(),source.tokens.map(x=>x.startsWith('0x')?x.slice(2):Buffer.from(x).toString('hex')).sort());}
   for(const q of ['配信','Apex Legends','！','abcd','abcefgx','イベント 123','İstanbul','Σοσς','a"b','']){const expected=(await pg.query('SELECT id FROM doc WHERE title ILIKE $1 OR title % $2 ORDER BY id',['%'+q.replace(/[\\%_]/g,c=>'\\'+c)+'%',q])).rows.map(r=>r.id),actual=await probeSearchExperiment(db,'fts-count',q,{budget:20000});assert.equal(actual.overflow,false);assert.deepEqual(actual.ids,expected,q);}
   const common=await probeSearchExperiment(db,'fts-count','配信',{budget:1,literalBudget:200});assert.equal(common.overflow,false,'short literal scan is independently bounded after exact trigram count pruning');assert.equal(common.trigramVisited,0);assert.ok(common.ids.length>=100);
   await db.prepare('UPDATE source SET title=? WHERE id=1').bind('Atomic UNIQUE').run();assert.deepEqual((await probeSearchExperiment(db,'fts-count','UNIQUE')).ids,[1]);await db.prepare('DELETE FROM source WHERE id=1').run();assert.deepEqual((await probeSearchExperiment(db,'fts-count','UNIQUE')).ids,[]);assert.equal((await db.prepare('SELECT count(*)n FROM build').first()).n,0);
   await db.prepare("CREATE TRIGGER fail_late AFTER INSERT ON source WHEN NEW.title='fail' BEGIN SELECT RAISE(ABORT,'late fail');END").run();await assert.rejects(db.prepare("INSERT INTO source VALUES(999,'fail')").run());assert.equal((await db.prepare('SELECT count(*)n FROM doc WHERE id=999').first()).n,0);
  });
 }finally{await mf?.dispose();await pg.close();}
});
