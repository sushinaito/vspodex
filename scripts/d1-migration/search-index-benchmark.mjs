/** Finite, offline-only design benchmark; never uses application bindings. */
import {writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {prepareSearchIndexDocument,searchExperimentSchema,writeSearchExperiment,probeSearchExperiment,searchSqlMaintenanceSchema} from './search-index-experiment.mjs';
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json')),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');
const count=30000,output=process.argv[2];if(!output)throw Error('Explicit output path required');
const games=['Apex Legends','VALORANT','Minecraft','Monster Hunter Wilds','Overwatch 2','Stardew Valley','League of Legends','ストリートファイター6','どうぶつの森','雑談'];
const activities=['朝活ランクで優勝したい！','今日もみんなでのんびり遊ぶ','新シーズン初見プレイ','大会練習チームでがんばる','歌枠リクエストありがとう','イベント振り返りとお知らせ'];
const title=i=>`【${games[i%games.length]}】${activities[Math.floor(i/10)%activities.length]} / 配信者${i%60} ぶいすぽっ！ ${i%997===0?'渡り廊下の秘密 ':''}#${i} ${2024+i%3}-${String(1+i%12).padStart(2,'0')}-${String(1+i%28).padStart(2,'0')}`;
const report={kind:'local design experiment only',count,fixture:'synthetic multilingual game/creator/agency/series titles; NOT sampled production distribution',node:process.version,variants:[],quotaImpact:'0 hosted/provider calls; local ephemeral workerd only'};
const instance=()=>new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'search-design',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'local-search-design'}}]}),telemetry:{enabled:false}});
const write=async(db,mode,docs)=>{if(mode!=='fts-count')return writeSearchExperiment(db,mode,docs);const payload=JSON.stringify(docs.map(({id,title})=>({id,title}))),start=performance.now(),r=await db.prepare("INSERT INTO source(id,title)SELECT json_extract(value,'$.id'),json_extract(value,'$.title')FROM json_each(?)WHERE 1 ON CONFLICT(id)DO UPDATE SET title=excluded.title").bind(payload).run();return {ms:performance.now()-start,reads:r.meta.rows_read,writes:r.meta.rows_written,size:r.meta.size_after,requestBytes:Buffer.byteLength(payload),sqlMs:r.meta.duration};};
const persist=()=>writeFileSync(output,JSON.stringify(report,null,2)+'\n');
let mf;
try{
 mf=instance();let db=await mf.getD1Database('DB');await db.prepare('CREATE TABLE source(id INTEGER PRIMARY KEY,title TEXT)').run();let base;
 for(let start=1;start<=count;start+=100){const payload=JSON.stringify(Array.from({length:100},(_,n)=>({id:start+n,title:title(start+n)})));base=await db.prepare("INSERT INTO source SELECT json_extract(value,'$.id'),json_extract(value,'$.title')FROM json_each(?)").bind(payload).run();}
 report.sourceTableBytes=base.meta.size_after;report.sourceTitleBytes=(await db.prepare('SELECT sum(length(CAST(title AS BLOB)))n FROM source').first()).n;await mf.dispose();mf=null;persist();
 for(const mode of process.argv[3]==='sql'?['fts-count']:['btree','fts'])for(const widths of mode==='fts-count'?[[3]]:[[3],[1,2,3]]){
  mf=instance();db=await mf.getD1Database('DB');for(const sql of mode==='fts-count'?searchSqlMaintenanceSchema():searchExperimentSchema(mode))await db.prepare(sql).run();const v={mode,widths,import:{batches:0,reads:0,writes:0,ms:0,requestBytes:0,literalPostings:0,trigramPostings:0},probes:[]};
  for(let start=1;start<=count;start+=100){const docs=Array.from({length:100},(_,n)=>prepareSearchIndexDocument(start+n,title(start+n),widths));const receipt=await write(db,mode,docs);for(const key of ['reads','writes','ms','requestBytes'])v.import[key]+=receipt[key];v.import.batches++;v.totalDbBytes=receipt.size;v.import.literalPostings+=docs.reduce((s,d)=>s+d.literal.length,0);v.import.trigramPostings+=docs.reduce((s,d)=>s+d.trigrams.length,0);if(start%5000===1)process.stdout.write(JSON.stringify({progress:mode+'/'+widths,documents:start+99,dbBytes:receipt.size,writes:v.import.writes})+'\n');}
  v.derivedBytes=v.totalDbBytes-report.sourceTableBytes;v.bytesPerTitle=v.derivedBytes/count;v.importWritesPerTitle=v.import.writes/count;
  for(const q of ['渡り廊下の秘密','ぶいすぽっ','配信','猫','Apex Legends','大会練習','#1234','！','不存在']){
   const r=await probeSearchExperiment(db,mode,q,{widths,budget:20000,literalBudget:mode==='fts-count'?50000:20000});const {ids,...metrics}=r;v.probes.push({q,...metrics,resultCount:ids.length});
   if(r.overflow){const full=await probeSearchExperiment(db,mode,q,{widths,budget:1000000});const {ids:all,...rest}=full;v.probes.push({q,budget:1000000,...rest,resultCount:all.length,qualification:'finite diagnostic only; this is not an accepted runtime budget'});}
  }
  v.typicalTitleUpdate=await write(db,mode,[prepareSearchIndexDocument(15000,'【VALORANT】大会練習チームでがんばる / 配信者0 ぶいすぽっ！ #15000 2026-09-29',widths)]);
  v.ingest100=await write(db,mode,Array.from({length:100},(_,n)=>prepareSearchIndexDocument(count+n+1,title(count+n+1),widths)));
  report.variants.push(v);persist();process.stdout.write(JSON.stringify({completed:mode+'/'+widths,totalDbBytes:v.totalDbBytes,derivedBytes:v.derivedBytes,importWritesPerTitle:v.importWritesPerTitle,update:v.typicalTitleUpdate})+'\n');await mf.dispose();mf=null;
 }
}finally{await mf?.dispose();persist();}
