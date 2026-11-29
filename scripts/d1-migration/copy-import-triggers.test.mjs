/**
 * Which target triggers must not exist while rows are imported.
 *
 * Failure mode recorded before the fix (hosted rehearsal, 2026-10-02, production data):
 * `verify` failed with "Exact target values mismatch: public.external_streamer_live_state chunk 0".
 * 36 of 326 rows had `wanted_until` and `event_until` set to import time + 1 hour: the import
 * inserted `public.stream_collaborator` rows after the live-state rows, and the runtime trigger
 * `app_external_live_collaborator_insert` upserted live state for every live host. Importing a row
 * fired business logic that writes copied tables with wall-clock values, and could create rows the
 * source never had. The synthetic fixtures had no such rows, so every local rehearsal passed.
 *
 * Expected: the triggers through which an import INSERT can reach a write to a copied table are
 * found statically from the generated schema and created only after the import. With them absent,
 * nothing an import INSERT can fire writes a copied table; every other trigger (constraint checks,
 * derived search and revision state) exists during the import. A statement the analysis cannot
 * classify is an error, never "no writes".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createContract,importBatchFor,importCompletionStatement} from './transfer.mjs';
import {prepareSongSearch} from './song-search-schema.mjs';
import {readTargetSchema} from './copy-verifier.mjs';

const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const load=()=>import('./copy-import-triggers.mjs');
async function database(t,names) {
 const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json')),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'copy-import-triggers',modules:true,script:'export default{fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:Object.fromEntries(names.map(n=>[n,'copy-import-triggers-'+n.toLowerCase()]))}]}),telemetry:{enabled:false}});
 t.after(()=>mf.dispose());
 return Promise.all(names.map(n=>mf.getD1Database(n)));
}

const COPIED=['copied_a','copied_b','copied_c','copied_d'];
const SCHEMA=[
 'CREATE TABLE app_parent(id TEXT PRIMARY KEY) STRICT',
 'CREATE TABLE copied_a(id TEXT PRIMARY KEY,v TEXT) STRICT',
 'CREATE TABLE copied_b(id TEXT PRIMARY KEY,a TEXT REFERENCES copied_a(id) ON DELETE CASCADE,v TEXT) STRICT',
 'CREATE TABLE copied_c(id TEXT PRIMARY KEY,p TEXT,CONSTRAINT c_parent FOREIGN KEY (p) REFERENCES "app_parent" (id) ON DELETE SET NULL ON UPDATE NO ACTION) STRICT',
 'CREATE TABLE copied_d(id TEXT PRIMARY KEY,v TEXT) STRICT',
 'CREATE TABLE app_log(id INTEGER PRIMARY KEY,v TEXT) STRICT',
 'CREATE TABLE app_queue(id INTEGER PRIMARY KEY CHECK(id=1),v TEXT) STRICT',
 'CREATE INDEX copied_b_a ON copied_b(a)',
 'CREATE VIEW app_view AS SELECT id FROM copied_a',
 // A constraint check and derived state: both must exist while rows are imported.
 "CREATE TRIGGER check_a BEFORE INSERT ON copied_a BEGIN SELECT CASE WHEN NEW.id='' THEN RAISE(ABORT,'empty id') END; END",
 "CREATE TRIGGER derive_a AFTER INSERT ON copied_a BEGIN INSERT INTO app_log(v) VALUES('a:'||NEW.id); END",
 // A direct write to a copied table.
 "CREATE TRIGGER direct_b AFTER INSERT ON copied_b WHEN NEW.v='live' BEGIN UPDATE copied_a SET v='touched at '||datetime('now') WHERE id=NEW.a; END",
 // A cascade through a single-row application table: its root is what must wait, not only the last step.
 "CREATE TRIGGER enqueue_a AFTER INSERT ON copied_a WHEN NEW.v='live' BEGIN INSERT INTO app_queue(id,v) VALUES(1,NEW.id); END",
 "CREATE TRIGGER apply_queue AFTER INSERT ON app_queue BEGIN INSERT INTO copied_d(id,v) VALUES(NEW.v,'created') ON CONFLICT(id) DO UPDATE SET v='again'; DELETE FROM app_queue WHERE id=NEW.id; END",
 // Reached only through an upsert's UPDATE: an UPDATE trigger on a copied table.
 "CREATE TRIGGER update_d AFTER UPDATE OF v ON copied_d BEGIN INSERT INTO app_log(v) VALUES('d:'||NEW.id); END",
 // A foreign-key action: the trigger writes no copied table itself, the delete it issues does.
 "CREATE TRIGGER prune_c AFTER INSERT ON copied_c WHEN NEW.id='prune' BEGIN DELETE FROM app_parent WHERE id='old'; END",
 // Runtime only: nothing an import INSERT fires reaches it once the roots above wait.
 "CREATE TRIGGER runtime_a AFTER UPDATE ON copied_a BEGIN UPDATE copied_b SET v='followed' WHERE a=NEW.id; END",
 "INSERT INTO app_parent(id) VALUES('old'),('kept')",
 "INSERT INTO app_log(v) VALUES('seed')",
];

test('the triggers through which an import INSERT reaches a copied table are deferred, by their roots; everything else stays',async t=>{
 const{importTriggerPlan}=await load();
 const plan=importTriggerPlan(SCHEMA,COPIED);
 assert.deepEqual(plan.deferred,['direct_b','enqueue_a','prune_c']);
 assert.deepEqual(plan.importStatements,SCHEMA.filter(sql=>!/TRIGGER (direct_b|enqueue_a|prune_c) /.test(sql)),'order kept');
 assert.deepEqual(plan.postImportStatements,SCHEMA.filter(sql=>/TRIGGER (direct_b|enqueue_a|prune_c) /.test(sql)));
 // With the deferred triggers absent, nothing an import INSERT fires writes a copied table.
 assert.deepEqual(plan.reachable.filter(trigger=>trigger.copiedWrites.length).map(trigger=>trigger.name),[]);
 assert.deepEqual(plan.reachable.map(trigger=>trigger.name).sort(),['check_a','derive_a']);
 // The engine agrees: import-time schema, rows inserted as the import inserts them, then the remaining triggers.
 const[twoPhase,single]=await database(t,['TWO','SINGLE']);
 for(const sql of plan.importStatements)await twoPhase.prepare(sql).run();
 const rows=[["INSERT INTO copied_a(id,v) VALUES('a1','live'),('a2','live'),('a3',NULL)"],["INSERT INTO copied_b(id,a,v) VALUES('b1','a1','live')"],["INSERT INTO copied_c(id,p) VALUES('c1','old'),('prune','kept')"],["INSERT INTO copied_d(id,v) VALUES('a1','source')"]];
 for(const[sql]of rows)await twoPhase.prepare(sql).run();
 const dump=async db=>Object.fromEntries(await Promise.all(COPIED.map(async name=>[name,(await db.prepare(`SELECT * FROM ${name} ORDER BY id`).all()).results])));
 const imported=await dump(twoPhase);
 assert.deepEqual(imported,{copied_a:[{id:'a1',v:'live'},{id:'a2',v:'live'},{id:'a3',v:null}],copied_b:[{id:'b1',a:'a1',v:'live'}],copied_c:[{id:'c1',p:'old'},{id:'prune',p:'kept'}],copied_d:[{id:'a1',v:'source'}]},'copied tables hold exactly the imported rows');
 assert.deepEqual((await twoPhase.prepare('SELECT v FROM app_log ORDER BY id').all()).results.map(r=>r.v),['seed','a:a1','a:a2','a:a3'],'derived state was built during the import');
 for(const sql of plan.postImportStatements)await twoPhase.prepare(sql).run();
 for(const sql of SCHEMA)await single.prepare(sql).run();
 assert.equal((await readTargetSchema(twoPhase)).hash,(await readTargetSchema(single)).hash,'the final schema is the one-pass schema');
 // The same rows on the complete schema, which is what the import did before the fix: values rewritten with the
 // wall clock, a foreign key cleared, and rows the source never had, one of which then collides with a source row.
 for(const[sql]of rows.slice(0,3))await single.prepare(sql).run();
 await assert.rejects(single.prepare(rows[3][0]).run(),/UNIQUE|constraint/i);
 const before=await dump(single);
 assert.match(before.copied_a[0].v,/^touched at /);
 assert.deepEqual([before.copied_b[0].v,before.copied_c[0].p,before.copied_d],['followed',null,[{id:'a1',v:'created'},{id:'a2',v:'created'}]]);
});

test('what a statement writes is read from the statement: upserts, REPLACE, foreign-key actions; an unclassified statement is an error',async()=>{
 const{importTriggerPlan,analyzeSchema}=await load();
 const model=analyzeSchema(SCHEMA);
 const trigger=name=>model.triggers.find(x=>x.name===name);
 assert.deepEqual([trigger('apply_queue').table,trigger('apply_queue').event,trigger('apply_queue').writes],['app_queue','INSERT',[['copied_d','INSERT'],['copied_d','UPDATE'],['app_queue','DELETE']]]);
 assert.deepEqual([trigger('update_d').event,trigger('update_d').writes],['UPDATE',[['app_log','INSERT']]]);
 assert.deepEqual(trigger('check_a').writes,[]);
 assert.deepEqual(model.foreignKeys,[{child:'copied_b',parent:'copied_a',onDelete:'CASCADE',onUpdate:'NO ACTION'},{child:'copied_c',parent:'app_parent',onDelete:'SET NULL',onUpdate:'NO ACTION'}]);
 assert.deepEqual(model.seeds.map(seed=>seed.writes),[[['app_parent','INSERT']],[['app_log','INSERT']]]);
 // REPLACE deletes the rows it replaces; names are matched whatever their quoting or letter case.
 const replace=analyzeSchema(['CREATE TABLE "T"(id TEXT PRIMARY KEY)','CREATE TABLE u(id TEXT PRIMARY KEY)','CREATE TRIGGER r AFTER INSERT ON u BEGIN INSERT OR REPLACE INTO main."T"(id) VALUES(NEW.id); REPLACE INTO [t](id) VALUES(\'x\'); UPDATE OR REPLACE `t` SET id=\'y\'; END']);
 assert.deepEqual(replace.triggers[0].writes,[['t','INSERT'],['t','DELETE'],['t','INSERT'],['t','DELETE'],['t','UPDATE'],['t','DELETE']]);
 // Fail closed.
 for(const bad of [['PRAGMA foreign_keys=ON'],['CREATE TABLE t(id TEXT)','CREATE TRIGGER x AFTER INSERT ON t BEGIN VACUUM; END'],['CREATE TABLE t(id TEXT)','CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO t(id) VALUES(1) END'],['DROP TABLE t'],['CREATE TABLE t(id TEXT)','CREATE TRIGGER x AFTER INSERT ON missing BEGIN SELECT 1; END'],['CREATE TABLE t(id TEXT)','CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO missing(id) VALUES(1); END']])assert.throws(()=>analyzeSchema(bad),/import trigger analysis/i,JSON.stringify(bad));
 // A table that replaces on conflict deletes rows on a plain INSERT or UPDATE, and the foreign-key actions of that delete
 // run. That is not modelled, so it is refused (review finding: it used to be read as "no delete").
 for(const bad of [['CREATE TABLE app_slot(k TEXT PRIMARY KEY ON CONFLICT REPLACE,v TEXT)'],['CREATE TABLE t(id TEXT PRIMARY KEY,u TEXT,UNIQUE(u) ON CONFLICT REPLACE)'],['CREATE TABLE t(id TEXT PRIMARY KEY)','ALTER TABLE t ADD COLUMN v TEXT NOT NULL ON CONFLICT REPLACE DEFAULT \'x\'']])assert.throws(()=>analyzeSchema(bad),/import trigger analysis: .*ON CONFLICT REPLACE/i,JSON.stringify(bad));
 assert.equal(analyzeSchema(['CREATE TABLE t(id TEXT PRIMARY KEY ON CONFLICT ABORT,u TEXT UNIQUE ON CONFLICT IGNORE,v TEXT NOT NULL ON CONFLICT FAIL)']).relations.has('t'),true,'other conflict actions delete nothing');
 // The shape the review executed: the import INSERT fires a plain INSERT into a replacing table whose delete clears a copied row.
 assert.throws(()=>importTriggerPlan(['CREATE TABLE app_slot(k TEXT PRIMARY KEY ON CONFLICT REPLACE,v TEXT)','CREATE TABLE copied_a(id TEXT PRIMARY KEY,v TEXT)','CREATE TABLE copied_b(id TEXT PRIMARY KEY,slot TEXT REFERENCES app_slot(k) ON DELETE SET NULL)',"CREATE TRIGGER derive AFTER INSERT ON copied_a BEGIN INSERT INTO app_slot(k,v) VALUES('one',NEW.id); END"],['copied_a','copied_b']),/ON CONFLICT REPLACE/);
 // A named exemption: a trigger the import's own writes reach that is allowed to write copied tables, with its reason.
 // It must exist, be reached, and not sit on a copied table; nothing else is waved through.
 const queueWrite={sideWrites:[['app_queue','INSERT']]};
 assert.throws(()=>importTriggerPlan(SCHEMA,COPIED,queueWrite),/can still write a copied table/);
 const allowed=importTriggerPlan(SCHEMA,COPIED,{...queueWrite,exempt:[{trigger:'apply_queue',reason:'test: the queue consumer is allowed here'}]});
 assert.deepEqual([allowed.deferred,allowed.exempted,allowed.reachable.some(x=>x.name==='apply_queue')],[['direct_b','enqueue_a','prune_c'],['apply_queue'],false]);
 for(const exempt of [[{trigger:'apply_queue'}],[{trigger:'missing',reason:'x'}],[{trigger:'derive_a',reason:'on a copied table'}],[{trigger:'runtime_a',reason:'on a copied table'}]])assert.throws(()=>importTriggerPlan(SCHEMA,COPIED,{...queueWrite,exempt}),/exempt/i,JSON.stringify(exempt));
 assert.throws(()=>importTriggerPlan(SCHEMA,COPIED,{exempt:[{trigger:'apply_queue',reason:'nothing reaches it'}]}),/exempt/i,'an exemption nothing reaches is stale and refused');
 // Only the row batches refuse themselves while a deferred trigger exists (transfer.mjs). A side write is not guarded
 // that way, so it must not be able to fire a deferred trigger at all, an exemption notwithstanding.
 const feeding=[...SCHEMA,'CREATE TABLE app_feed(id INTEGER PRIMARY KEY) STRICT',"CREATE TRIGGER feed AFTER INSERT ON app_feed BEGIN INSERT INTO copied_b(id,a,v) VALUES('fed','a1','live'); END"];
 assert.throws(()=>importTriggerPlan(feeding,COPIED,{sideWrites:[['app_feed','INSERT']],exempt:[{trigger:'feed',reason:'test: allowed to insert the copied row'}]}),/deferred trigger can be fired by a side write/);
 // A seed statement of the schema itself must not depend on a trigger that waits: applying it in two steps would change the seed.
 assert.throws(()=>importTriggerPlan([...SCHEMA,"INSERT INTO copied_b(id,a,v) VALUES('seed','a1','live')"],COPIED),/seed/i);
 assert.throws(()=>importTriggerPlan(SCHEMA,[...COPIED,'not_a_table']),/import trigger analysis/i);
 // A write the import itself makes outside the copied tables is followed too: here it would reach a copied table.
 assert.throws(()=>importTriggerPlan(SCHEMA,COPIED,{sideWrites:[['app_queue','INSERT']]}),/can still write a copied table/);
 assert.deepEqual(importTriggerPlan(SCHEMA,COPIED,{sideWrites:[['app_log','INSERT']]}).deferred,['direct_b','enqueue_a','prune_c']);
 assert.throws(()=>importTriggerPlan(SCHEMA,COPIED,{sideWrites:[['copied_a','UPDATE']]}),/side write/);
});

test('a conflict policy is inherited by the triggers fired beneath it: under OR REPLACE a nested plain INSERT or UPDATE deletes',async t=>{
 // Failure mode recorded before the fix (external review round 1, finding 1). SQLite runs the statements of a trigger
 // with the conflict policy of the statement that fired it. The analysis attached a DELETE only to the table an
 // OR REPLACE statement names and lost the policy when it followed that event into the next trigger, so this chain was
 // read as harmless: `root` (on a copied table's INSERT) does INSERT OR REPLACE INTO app_a; `relay` (on app_a) does a
 // plain INSERT INTO app_b; a copied row references app_b ON DELETE SET NULL. Importing one source row replaces
 // app_b(1) and clears the copied reference. Classifier output was: deferred [], no copied write.
 // Expected: the effective policy is carried through the graph (once REPLACE is in effect every nested INSERT or
 // UPDATE also deletes on its table, with the foreign-key actions that follow), so the root is deferred, and on the
 // engine the referencing copied row is unchanged when rows are inserted on the import-time schema.
 const{importTriggerPlan,analyzeSchema}=await load();
 const tables=['CREATE TABLE app_a(id INTEGER PRIMARY KEY,v TEXT) STRICT','CREATE TABLE app_b(id INTEGER PRIMARY KEY,v TEXT) STRICT','CREATE TABLE public__source(id TEXT PRIMARY KEY) STRICT',
  'CREATE TABLE public__victim(id TEXT PRIMARY KEY,slot INTEGER REFERENCES app_b(id) ON DELETE SET NULL) STRICT'];
 const copied=['public__source','public__victim'],seed='INSERT INTO app_b(id) VALUES(1)';
 const relay='CREATE TRIGGER relay AFTER INSERT ON app_a BEGIN INSERT INTO app_b(id) VALUES(1); END';
 const shape=root=>[...tables,`CREATE TRIGGER root AFTER INSERT ON public__source BEGIN ${root}; END`,relay,seed];
 const reviewer=shape('INSERT OR REPLACE INTO app_a(id) VALUES(1)'),plan=importTriggerPlan(reviewer,copied);
 assert.deepEqual(plan.deferred,['root']);
 assert.deepEqual(plan.reachable.map(trigger=>trigger.name),[],'with the root waiting, the import fires nothing');
 // The engine: rows inserted as the import inserts them, on the import-time schema and, for contrast, on the whole schema.
 const[importTime,whole]=await database(t,['INHERIT','WHOLE']);
 const slot=async db=>(await db.prepare("SELECT slot FROM public__victim WHERE id='v'").first()).slot;
 for(const sql of plan.importStatements)await importTime.prepare(sql).run();
 for(const sql of reviewer)await whole.prepare(sql).run();
 for(const db of [importTime,whole]){await db.prepare("INSERT INTO public__victim(id,slot) VALUES('v',1)").run();await db.prepare("INSERT INTO public__source(id) VALUES('s')").run();}
 assert.equal(await slot(importTime),1,'the referencing copied row is unchanged');
 assert.equal(await slot(whole),null,'the engine inherits REPLACE: this is what the analysis has to see');
 for(const sql of plan.postImportStatements)await importTime.prepare(sql).run();
 assert.equal((await readTargetSchema(importTime)).hash,(await readTargetSchema(whole)).hash);
 // Every way a statement replaces starts the inherited policy, at any depth, for nested INSERT and UPDATE alike.
 assert.deepEqual(importTriggerPlan(shape('REPLACE INTO app_a(id) VALUES(1)'),copied).deferred,['root']);
 const byUpdate=[...tables,"CREATE TRIGGER root AFTER INSERT ON public__source BEGIN UPDATE OR REPLACE app_a SET v='x'; END",'CREATE TRIGGER relay AFTER UPDATE ON app_a BEGIN INSERT INTO app_b(id) VALUES(1); END',seed];
 assert.deepEqual(importTriggerPlan(byUpdate,copied).deferred,['root'],'UPDATE OR REPLACE starts it as well');
 // The policy belongs to one statement: a plain statement after a replacing one in the same body does not replace.
 assert.deepEqual(importTriggerPlan(shape("UPDATE OR REPLACE app_a SET v='x'; INSERT INTO app_a(id) VALUES(2)"),copied).deferred,[]);
 const updating=[...tables,'CREATE TRIGGER root AFTER INSERT ON public__source BEGIN INSERT OR REPLACE INTO app_a(id) VALUES(1); END',"CREATE TRIGGER relay AFTER INSERT ON app_a BEGIN UPDATE app_b SET id=1 WHERE id=2; END",seed];
 assert.deepEqual(importTriggerPlan(updating,copied).deferred,['root'],'a nested UPDATE under REPLACE deletes the row it collides with');
 const deep=[...tables,'CREATE TABLE app_c(id INTEGER PRIMARY KEY) STRICT','CREATE TRIGGER root AFTER INSERT ON public__source BEGIN INSERT OR REPLACE INTO app_c(id) VALUES(1); END',
  'CREATE TRIGGER hop AFTER INSERT ON app_c BEGIN INSERT INTO app_a(id) VALUES(1); END',relay,seed];
 assert.deepEqual(importTriggerPlan(deep,copied).deferred,['root'],'two triggers below the replacing statement');
 // Without REPLACE in effect the same chain deletes nothing: a plain or OR IGNORE insert either fails or is skipped.
 for(const root of ['INSERT INTO app_a(id) VALUES(1)','INSERT OR IGNORE INTO app_a(id) VALUES(1)']){const harmless=importTriggerPlan(shape(root),copied);assert.deepEqual([harmless.deferred,harmless.reachable.map(x=>x.name)],[[],['relay','root']],root);}
 // The policy that is in effect is the outermost explicit one. The analysis does not model that an outer IGNORE or
 // ABORT overrides a nested OR REPLACE (that only removes deletes): it stays on the safe side and defers.
 const overridden=[...tables,'CREATE TRIGGER root AFTER INSERT ON public__source BEGIN INSERT OR IGNORE INTO app_a(id) VALUES(1); END','CREATE TRIGGER relay AFTER INSERT ON app_a BEGIN INSERT OR REPLACE INTO app_b(id) VALUES(1); END',seed];
 assert.deepEqual(importTriggerPlan(overridden,copied).deferred,['root']);
 // A seed statement of the schema that replaces is followed with its policy too.
 assert.throws(()=>importTriggerPlan([...tables,'CREATE TABLE public__seeded(id TEXT PRIMARY KEY) STRICT',"CREATE TRIGGER waits AFTER INSERT ON public__seeded BEGIN UPDATE public__victim SET slot=NULL; END",'CREATE TRIGGER fill AFTER DELETE ON app_a BEGIN INSERT INTO public__seeded(id) VALUES(OLD.id); END','INSERT OR REPLACE INTO app_a(id) VALUES(1)'],[...copied,'public__seeded']),/seed/i);
 assert.deepEqual(analyzeSchema(reviewer).triggers.map(trigger=>[trigger.name,trigger.steps.map(step=>step.replace)]),[['root',[true]],['relay',[false]]]);
});

test('foreign keys and their actions are read as SQLite reads them, also with several REFERENCES clauses on one column',async()=>{
 // Failure mode recorded before the fix (internal probe of review round 2). A column with more than one column-level
 // REFERENCES clause was mis-parsed: the scan of the first clause ran past the second REFERENCES, so the second clause's
 // ON DELETE / ON UPDATE overwrote the first key's action (a CASCADE or SET NULL into a copied table was lost).
 // Expected: the parsed (child, parent, on delete, on update) multiset equals SQLite's own pragma_foreign_key_list (one
 // key per id; a composite key has one pragma row per column), for
 // these shapes and for the real generated schema, so a future mis-parse fails here.
 const{analyzeSchema}=await load(),{DatabaseSync}=await import('node:sqlite');
 const parents=['CREATE TABLE p(id INTEGER PRIMARY KEY,k TEXT UNIQUE)','CREATE TABLE q(id INTEGER PRIMARY KEY)'];
 const shapes=[
  'CREATE TABLE c(id INTEGER PRIMARY KEY,a INTEGER REFERENCES p(id) ON DELETE CASCADE REFERENCES q(id) ON UPDATE SET NULL)',
  'CREATE TABLE c(id INTEGER PRIMARY KEY,a INTEGER REFERENCES p(id) ON DELETE SET NULL REFERENCES p(id) ON UPDATE CASCADE)',
  'CREATE TABLE c(id INTEGER PRIMARY KEY,a INTEGER CONSTRAINT one REFERENCES p(id) ON DELETE CASCADE CONSTRAINT two REFERENCES q(id) ON DELETE RESTRICT ON UPDATE SET DEFAULT)',
  'CREATE TABLE c(id INTEGER PRIMARY KEY,a INTEGER REFERENCES p(id) ON DELETE CASCADE NOT NULL CHECK(a>0) REFERENCES q(id) ON UPDATE CASCADE)',
  "CREATE TABLE c(id INTEGER PRIMARY KEY,a TEXT COLLATE NOCASE DEFAULT 'x' REFERENCES p(k) MATCH SIMPLE ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED CHECK(a<>'') NOT NULL REFERENCES q(id) ON UPDATE SET NULL,b INTEGER,FOREIGN KEY(b) REFERENCES p(id) ON DELETE SET DEFAULT,FOREIGN KEY(b) REFERENCES q(id)) WITHOUT ROWID",
  'CREATE TABLE c(id INTEGER PRIMARY KEY,a INTEGER REFERENCES p(id) ON DELETE CASCADE,FOREIGN KEY(a) REFERENCES q(id) ON UPDATE CASCADE)',
 ];
 const parsed=statements=>analyzeSchema(statements).foreignKeys.map(key=>[key.child,key.parent,key.onDelete,key.onUpdate].join('|')).sort();
 const engine=statements=>{const db=new DatabaseSync(':memory:');try{for(const sql of statements)db.exec(sql);return db.prepare("SELECT m.name child,lower(f.\"table\") parent,f.on_delete,f.on_update FROM sqlite_schema m,pragma_foreign_key_list(m.name) f WHERE m.type='table' GROUP BY m.name,f.id").all().map(row=>[row.child.toLowerCase(),row.parent,row.on_delete,row.on_update].join('|')).sort();}finally{db.close();}};
 for(const shape of shapes)assert.deepEqual(parsed([...parents,shape]),engine([...parents,shape]),shape);
 const added=[...parents,'CREATE TABLE c(id INTEGER PRIMARY KEY)','ALTER TABLE c ADD COLUMN a INTEGER REFERENCES p(id) ON DELETE SET NULL REFERENCES q(id) ON UPDATE CASCADE'];
 assert.deepEqual(parsed(added),engine(added));
 // The real generated schema, every table.
 const{targetSchemaStatements}=await import('./copy-run-target.mjs'),built=targetSchemaStatements(catalog,{allowIncomplete:false});
 const real=engine(built.statements);
 assert.ok(real.length>=70);
 assert.deepEqual(parsed(built.statements),real);
});

test('real generated schema: no trigger an import INSERT can fire writes a copied table; the deferred set is exactly the known roots',async t=>{
 const{importTriggerPlan,analyzeSchema}=await load(),{targetSchemaStatements,IMPORT_SIDE_WRITES,IMPORT_EXEMPT_TRIGGERS}=await import('./copy-run-target.mjs');
 const contract=createContract(catalog),copied=contract.tables.map(table=>table.target),built=targetSchemaStatements(catalog,{allowIncomplete:false});
 // Besides rows, the import writes its identity, its receipts and the song search index of each song chunk: the list the
 // tool follows is what those statements really write.
 const sent=[...prepareSongSearch([{id:'00000000-0000-4000-8000-000000000001',title:'雪 Café'}]).statements.map(statement=>statement.sql),importBatchFor({table:'public.song',sequence:0,hash:'h',previousHash:null,rowCount:1,snapshotId:'s',catalogHash:'c',statements:[]},{importSchemaHash:'a'.repeat(64),absentTriggers:[]})[0].sql,
  importCompletionStatement({snapshotId:'s',catalogHash:'c'.repeat(64),importSchemaHash:'a'.repeat(64),chunkCount:1,heads:[['public.song',0,'b'.repeat(64)]]}).sql];
 const sideWritten=new Set(['_d1_import_state:INSERT']);
 // None of them names a conflict policy: the triggers they fire run with their own.
 for(const sql of sent)assert.doesNotMatch(sql,/\bOR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\b|\bREPLACE\s+INTO\b/i);
 for(const sql of sent){const write=/^\s*(INSERT)\s+INTO\s+(\w+)|^\s*(UPDATE)\s+(\w+)|^\s*(DELETE)\s+FROM\s+(\w+)/i.exec(sql);if(write)sideWritten.add((write[2]??write[4]??write[6])+':'+(write[1]??write[3]??write[5]).toUpperCase());else assert.match(sql,/^\s*WITH\b/,'a read-only verification statement');}
 // auth-seed and import also write the Auth tables on the import-time schema (seed, orphan barriers, replayed deletions,
 // closing the identity gate): every write statement of the module they call.
 const authSource=readFileSync(new URL('../../packages/db/src/d1/auth-identity-sync.ts',import.meta.url),'utf8');
 for(const write of authSource.matchAll(/\b(INSERT)\s+INTO\s+(app_auth_\w+)|\b(UPDATE)\s+(app_auth_\w+)\s+SET|\b(DELETE)\s+FROM\s+(app_auth_\w+)/g))sideWritten.add((write[2]??write[4]??write[6])+':'+(write[1]??write[3]??write[5]));
 assert.ok([...sideWritten].filter(event=>event.startsWith('app_auth_')).length>=5);
 assert.doesNotMatch(authSource,/\bOR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\b|\bREPLACE\s+INTO\b/i);
 assert.deepEqual(IMPORT_SIDE_WRITES.map(event=>event.join(':')).sort(),[...sideWritten].sort());
 // One trigger those writes reach may write copied tables, by name and with its reason: the account-deletion cascade
 // behind an Auth barrier. Without the exemption the analysis reports it, so the Auth writes really are followed.
 assert.deepEqual(IMPORT_EXEMPT_TRIGGERS.map(item=>item.trigger),['app_auth_identity_tombstone__cascade']);
 assert.ok(IMPORT_EXEMPT_TRIGGERS.every(item=>item.reason.length>40));
 assert.throws(()=>importTriggerPlan(built.statements,copied,{sideWrites:IMPORT_SIDE_WRITES}),/can still write a copied table/);
 assert.throws(()=>importTriggerPlan(built.statements,copied,{sideWrites:IMPORT_SIDE_WRITES.filter(([table])=>!table.startsWith('app_auth_')),exempt:IMPORT_EXEMPT_TRIGGERS}),/exempt/i);
 const plan=importTriggerPlan(built.statements,copied,{sideWrites:IMPORT_SIDE_WRITES,exempt:IMPORT_EXEMPT_TRIGGERS}),model=analyzeSchema(built.statements);
 assert.deepEqual(plan.exempted,['app_auth_identity_tombstone__cascade']);
 // A reviewed list: a trigger that newly lands here (or leaves) changes what exists during an import and must be looked at.
 assert.deepEqual(plan.deferred,['app_cursor_live_insert','app_external_live_collaborator_insert','app_external_live_observation_insert','app_websub_record_0']);
 assert.deepEqual(built.deferredTriggers,plan.deferred,'the copy tool uses this plan');
 assert.equal(plan.importStatements.length+plan.postImportStatements.length,built.statements.length);
 // The guarantee, computed from the schema: start from an INSERT on every copied table, follow every trigger that is not
 // deferred through trigger bodies, upsert updates, REPLACE deletes and foreign-key actions; no copied table is written.
 const copiedSet=new Set(copied),offenders=plan.reachable.filter(trigger=>trigger.copiedWrites.length);
 assert.deepEqual(offenders.map(trigger=>trigger.name),[]);
 assert.ok(plan.reachable.length>=30,'constraint and derived-state triggers still run during the import: '+plan.reachable.length);
 for(const name of ['app_cursor_capture_apply','app_external_live_archive_preserve','app_external_live_collaborator_update','app_websub_record_1'])assert.equal(plan.reachable.some(trigger=>trigger.name===name),false,name+' is out of reach once its root waits');
 // The derived state the verifier proves is built by triggers that stay.
 const staying=plan.reachable.flatMap(trigger=>trigger.writes.map(([table])=>table));
 for(const table of ['app_reverse_text','app_correction_revision'])assert.ok(staying.includes(table),table+' is maintained during the import');
 assert.ok(staying.some(table=>table.startsWith('app_search_')),'application search documents are maintained during the import');
 // The parse is checked against the engine and against a second, cruder reading of every trigger.
 const[db]=await database(t,['REAL']);
 for(const sql of plan.importStatements)await db.prepare(sql).run();
 for(const sql of plan.postImportStatements)await db.prepare(sql).run();
 const stored=(await db.prepare("SELECT name,tbl_name FROM sqlite_schema WHERE type='trigger' ORDER BY name").all()).results;
 assert.deepEqual(model.triggers.map(x=>[x.name,x.table]).sort(),stored.map(row=>[row.name,row.tbl_name.toLowerCase()]).sort(),'trigger names and tables as SQLite parsed them');
 const tables=new Set((await db.prepare("SELECT name FROM sqlite_schema WHERE type IN('table','view')").all()).results.map(row=>row.name.toLowerCase()));
 for(const trigger of model.triggers) {
  const body=trigger.sql.slice(trigger.sql.search(/\bBEGIN\b/)),crude=new Set();
  for(const match of body.matchAll(/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`\[]?(\w+)/gi))if(tables.has(match[1].toLowerCase()))crude.add(match[1].toLowerCase());
  assert.deepEqual([...new Set(trigger.writes.map(([table])=>table))].sort(),[...crude].sort(),'written tables of '+trigger.name);
 }
 // Every trigger that writes a copied table and stays is reachable only at run time.
 const runtimeWriters=model.triggers.filter(x=>x.writes.some(([table])=>copiedSet.has(table))&&!plan.deferred.includes(x.name));
 assert.ok(runtimeWriters.length>=30&&runtimeWriters.every(x=>!plan.reachable.some(r=>r.name===x.name)));
 // Two steps or one, the target ends with the same schema.
 const[single]=await database(t,['SINGLE']);
 for(const sql of built.statements)await single.prepare(sql).run();
 assert.equal((await readTargetSchema(db)).hash,(await readTargetSchema(single)).hash);
 t.diagnostic(JSON.stringify({triggers:model.triggers.length,deferred:plan.deferred,reachableDuringImport:plan.reachable.length,runtimeOnlyWritersOfCopiedTables:runtimeWriters.length,foreignKeys:model.foreignKeys.length}));
});
