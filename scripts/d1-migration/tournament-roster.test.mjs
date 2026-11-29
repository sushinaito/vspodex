import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

// Tournament rosters (Oct 12): the daily reviewer saves each team's roster from public sources, and the instant
// reviewer looks it up, so an abbreviated team name in a title ("CC NEXT") resolves to its members at once.
const root=new URL('../../',import.meta.url).pathname;
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
async function load(){
 const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export * from './packages/db/src/d1/correction-roster.ts';",loader:'ts'},bundle:true,format:'esm',platform:'node',write:false,logLevel:'silent'});
 const dir=mkdtempSync(tmpdir()+'/d1-roster-');writeFileSync(dir+'/roster.mjs',code.outputFiles[0].text);
 return {dir,module:await import(pathToFileURL(dir+'/roster.mjs'))};
}
const local=name=>{const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');return new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name}}]}),telemetry:{enabled:false}});};
const cc={action:'upsert',tag:'ltk',team:'Camellia Crown',tier:'NEXT',aliases:['CC NEXT','CCNEXT'],reason:'LTK Season: Finale team list',
 members:[{name:'叶',role:'TOP'},{name:'ゆふな',role:'JG'},{name:'空澄セナ',role:'MID'},{name:'獅子堂あかり',role:'ADC'},{name:'鷹宮リオン',role:'SUP'},{name:'Yuhi',role:'COACH'}],
 sources:['https://gamernokakurega.com/ltk-season-finale/']};

test('the roster table is additive and idempotent; a roster is saved, left unchanged, updated and deleted through one batch each',async()=>{
 const {dir,module:m}=await load();const mf=local('roster-local');
 try{
  const d1=await mf.getD1Database('DB');
  const {tournamentRosterSchemaStatements,tournamentRosterReadback}=await import('./tournament-roster-schema.mjs');
  for(let i=0;i<2;i++)for(const s of tournamentRosterSchemaStatements)await d1.prepare(s.sql).run();
  assert.deepEqual(JSON.parse((await d1.prepare(tournamentRosterReadback).first()).installed),{app_tournament_roster:1});
  let batches=0;const binding={prepare:sql=>d1.prepare(sql),batch:s=>{batches++;return d1.batch(s);}};
  assert.deepEqual(await m.editD1TournamentRoster(binding,cc),{status:'applied',changed:1});
  assert.deepEqual(await m.editD1TournamentRoster(binding,cc),{status:'unchanged',changed:0});
  const row=await d1.prepare('SELECT tag,team,tier,aliases,members,sources FROM app_tournament_roster').first();
  assert.deepEqual({...row,aliases:JSON.parse(row.aliases),members:JSON.parse(row.members),sources:JSON.parse(row.sources)},{tag:'ltk',team:'Camellia Crown',tier:'NEXT',aliases:cc.aliases,members:cc.members,sources:cc.sources});
  assert.deepEqual(await m.editD1TournamentRoster(binding,{...cc,members:cc.members.slice(0,5)}),{status:'applied',changed:1});
  assert.equal(JSON.parse((await d1.prepare('SELECT members FROM app_tournament_roster').first()).members).length,5);
  assert.deepEqual(await m.editD1TournamentRoster(binding,{action:'delete',tag:'ltk',team:'Camellia Crown',tier:'NEXT',reason:'wrong team'}),{status:'applied',changed:1});
  assert.deepEqual(await m.editD1TournamentRoster(binding,{action:'delete',tag:'ltk',team:'Camellia Crown',tier:'NEXT',reason:'wrong team'}),{status:'missing',changed:0});
  // Writes only through batches: the corrections binding fences every batch.
  assert.equal(batches,5);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});

test('invalid rosters are refused before any write; the table is bounded; lookup finds a team by tag, name, abbreviation or member',async()=>{
 const {dir,module:m}=await load();const mf=local('roster-bounds');
 try{
  const d1=await mf.getD1Database('DB');
  const {tournamentRosterSchemaStatements}=await import('./tournament-roster-schema.mjs');
  for(const s of tournamentRosterSchemaStatements)await d1.prepare(s.sql).run();
  let batches=0;const binding={prepare:sql=>d1.prepare(sql),batch:s=>{batches++;return d1.batch(s);}};
  const bad=[
   {...cc,members:[]},{...cc,members:Array.from({length:9},(_,i)=>({name:'p'+i,role:'TOP'}))},{...cc,members:[{name:'A',role:'TOP'},{name:'a',role:'JG'}]},
   {...cc,sources:[]},{...cc,sources:['http://example.com/x']},{...cc,sources:['https://example.com/'+'x'.repeat(300)]},
   {...cc,aliases:Array.from({length:9},(_,i)=>'a'+i)},{...cc,tag:'LTK'},{...cc,tag:''},{...cc,team:''},{...cc,team:'x'.repeat(81)},{...cc,tier:'x'.repeat(25)},
   {...cc,members:[{name:'',role:'TOP'}]},{...cc,members:[{name:'x'.repeat(61),role:'TOP'}]},{...cc,members:[{name:'A',role:'x'.repeat(17)}]},
   {...cc,action:'replace'},
   // A source must be an https URL with a host (Codex round 1).
   {...cc,sources:['https://?q']},{...cc,sources:['https://']},{...cc,sources:['https:///path']},{...cc,sources:['https://@/x']},{...cc,sources:['https://localhost/x']},
   // Duplicates are compared after NFKC (round 2): a full-width form is the same name or alias.
   {...cc,members:[{name:'K',role:'TOP'},{name:'Ｋ',role:'JG'}]},{...cc,aliases:['CC NEXT','ＣＣ ＮＥＸＴ']},
   // Spacing variants too (round 5): the lookup and the check fold spacing, so they are the same name.
   {...cc,members:[{name:'空澄  セナ',role:'MID'},{name:'空澄 セナ',role:'JG'}]},{...cc,aliases:['CC NEXT','CC  NEXT']},
  ];
  for(const input of bad)assert.deepEqual(await m.editD1TournamentRoster(binding,input),{status:'invalid_roster',changed:0},JSON.stringify(input).slice(0,120));
  assert.equal(batches,0);
  // Bounded: at the limit a new team is refused, while an existing one can still be corrected.
  const n=m.TOURNAMENT_ROSTER_LIMIT;assert.equal(n,500);
  for(let i=0;i<n;i+=50)await d1.batch(Array.from({length:Math.min(50,n-i)},(_,j)=>d1.prepare("INSERT INTO app_tournament_roster VALUES('fill',?1,'','[]','[]','[]','',0)").bind('t'+(i+j))));
  assert.deepEqual(await m.editD1TournamentRoster(binding,cc),{status:'roster_limit',changed:0});
  assert.deepEqual(await m.editD1TournamentRoster(binding,{...cc,tag:'fill',team:'t1',tier:''}),{status:'applied',changed:1});
  await d1.prepare("DELETE FROM app_tournament_roster WHERE tag='fill'").run();
  assert.deepEqual(await m.editD1TournamentRoster(binding,cc),{status:'applied',changed:1});
  await m.editD1TournamentRoster(binding,{...cc,team:'Iris Tiara',aliases:['IT NEXT'],members:[{name:'橘ひなの',role:'TOP'}]});
  // The instant reviewer's read: one bounded SELECT matching tag, team, alias or member name as a plain substring
  // (instr, not LIKE: D1 refuses a LIKE pattern over 50 bytes, about 16 Japanese characters; round 5).
  const find=async term=>(await d1.prepare(m.TOURNAMENT_ROSTER_LOOKUP_SQL).bind(m.rosterSearchTerm(term)).all()).results.map(r=>r.team+' '+r.tier);
  assert.deepEqual(await find('CC NEXT'),['Camellia Crown NEXT']);
  assert.deepEqual(await find('空澄セナ'),['Camellia Crown NEXT']);
  assert.deepEqual(await find('Camellia'),['Camellia Crown NEXT']);
  assert.deepEqual((await find('ltk')).sort(),['Camellia Crown NEXT','Iris Tiara NEXT']);
  assert.deepEqual(await find('%'),[]);
  assert.deepEqual(await find('_'),[]);
  // Matched on decoded, NFKC-normalized, case-folded text (Codex round 4): a full-width title form, a different case,
  // a name with a quote, and a title whose spacing differs all find the roster; the term never spans two fields.
  assert.deepEqual(await find('ＣＣ ＮＥＸＴ'),['Camellia Crown NEXT']);
  assert.deepEqual(await find('cc next'),['Camellia Crown NEXT']);
  assert.deepEqual(await find('CC\n NEXT'),['Camellia Crown NEXT']);
  assert.deepEqual((await find('ＬＴＫ')).sort(),['Camellia Crown NEXT','Iris Tiara NEXT']);
  const long='とても長い名前のメンバーさんですよね';
  await m.editD1TournamentRoster(binding,{...cc,team:'Quote Team',aliases:['QT "B"','ﬃ'.repeat(20)],members:[{name:'Ann "Ace" Lee',role:'TOP'},{name:'Élise',role:'JG'},{name:long,role:'MID'}]});
  assert.deepEqual(await find('Ann "Ace" Lee'),['Quote Team NEXT']);
  assert.deepEqual(await find('QT "B"'),['Quote Team NEXT']);
  assert.deepEqual(await find('élise'),['Quote Team NEXT']);
  assert.deepEqual(await find('Lee'),['Quote Team NEXT']);
  assert.deepEqual(await find('TOP'),[]);
  assert.deepEqual(await find('NEXT CC'),[]);
  // A long Japanese name (over D1's 50-byte LIKE limit) is found; a term that NFKC lengthens is not cut to a prefix.
  assert.deepEqual(await find(long),['Quote Team NEXT']);
  assert.deepEqual(await find('ﬃ'.repeat(20)),['Quote Team NEXT']);
  assert.deepEqual(await find('ﬃ'.repeat(21)),[]);
  // An empty or blank term matches nothing.
  assert.deepEqual(await find(''),[]);
  assert.deepEqual(await find('   '),[]);
  // More matches than the reviewer is shown: the query returns one extra row, so the reviewer can say more exist.
  assert.equal(m.TOURNAMENT_ROSTER_LOOKUP_ROWS,5);
  for(let i=1;i<=5;i++)await m.editD1TournamentRoster(binding,{...cc,team:'Extra '+i,aliases:[],members:[{name:'extra '+i,role:'TOP'}]});
  assert.equal((await find('ltk')).length,6);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});
