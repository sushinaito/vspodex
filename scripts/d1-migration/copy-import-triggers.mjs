/**
 * Which target triggers must not exist while rows are imported. Pure: reads SQL text only.
 *
 * The import inserts every source row into its copied table. A runtime trigger fired by such an
 * INSERT must not write a copied table: it would overwrite copied values with wall-clock values or
 * create rows the source never had (hosted rehearsal, 2026-10-02: `verify` failed on
 * `public.external_streamer_live_state` after `app_external_live_collaborator_insert` ran for every
 * imported collaborator of a live stream). SQLite cannot switch a trigger off, and the runtime
 * definitions are not changed for the copy, so those triggers are created after the import.
 *
 * The rule is computed from the schema statements, not listed by hand:
 * - an event is (table, INSERT | UPDATE | DELETE);
 * - a trigger fires on its event and causes the events its body statements write: an INSERT also
 *   causes UPDATE when it has an upsert's DO UPDATE and DELETE when it replaces (OR REPLACE,
 *   REPLACE INTO, UPDATE OR REPLACE); column lists (UPDATE OF) and WHEN conditions are ignored, so
 *   a trigger is assumed to fire whenever its event occurs;
 * - a conflict policy is inherited: SQLite runs the statements of a trigger with the policy of the
 *   statement that fired it. Once a statement replaces, every INSERT and UPDATE in every trigger
 *   fired beneath it, at any depth, also deletes on its own table. The flag is carried with each
 *   event and never dropped. That an outer IGNORE, ABORT, FAIL or ROLLBACK overrides a nested
 *   OR REPLACE is not modelled: it only removes deletes, and the other policies add no write that
 *   is not already assumed (every statement is assumed to run);
 * - a DELETE or UPDATE causes the foreign-key actions of the referencing tables (CASCADE deletes,
 *   SET NULL / SET DEFAULT / ON UPDATE CASCADE updates), which fire those tables' triggers;
 * - a table whose constraint says ON CONFLICT REPLACE deletes rows on a plain INSERT or UPDATE.
 *   That is not modelled: such a table is refused (the generated schema has none);
 * - DEFERRED are the triggers on an INSERT of a copied table from which any write of a copied table
 *   follows. Deferring the root of a chain, not its last step, keeps half a chain from running (a
 *   queued row whose consumer does not exist yet). Every other trigger exists during the import:
 *   constraint checks and the derived state the verifier proves.
 *
 * With the deferred triggers absent, nothing that follows from an import INSERT writes a copied
 * table; `importTriggerPlan` proves that for the schema it is given and refuses otherwise. A
 * statement it cannot classify is an error, never "no writes".
 */
import {tokenizeSqlite} from './d1-hosted-limits.mjs';

const fail=message=>{throw new Error('Import trigger analysis: '+message);};
const word=token=>token?.type==='word'?token.text.toUpperCase():null;
/** A name as SQLite matches it (`name`: unquoted, lower case) and as it is stored (`text`: unquoted). */
function nameAt(tokens,index) {
 // An optional schema qualifier ("main".name) is skipped.
 const at=tokens[index+1]?.type==='.'?index+2:index,token=tokens[at];
 if(!token||!['word','quoted','string'].includes(token.type))fail('unreadable name');
 const text=token.type==='word'?token.text:token.text[0]==='['?token.text.slice(1,-1):token.text.slice(1,-1).replaceAll(token.text[0]+token.text[0],token.text[0]);
 return{name:text.toLowerCase(),text,next:at+1};
}
/**
 * One INSERT, REPLACE, UPDATE or DELETE statement: the events it causes directly (a SELECT causes
 * none) and whether it replaces, which the triggers it fires inherit.
 */
function stepOf(tokens) {
 const first=word(tokens[0]);
 if(first==='SELECT')return{events:[],replace:false};
 if(first==='INSERT'||first==='REPLACE') {
  let at=1,replace=first==='REPLACE';
  if(first==='INSERT'&&word(tokens[at])==='OR'){replace=word(tokens[at+1])==='REPLACE';at+=2;}
  if(word(tokens[at])!=='INTO')fail('unreadable INSERT');
  const{name}=nameAt(tokens,at+1),events=[[name,'INSERT']];
  if(tokens.some((token,i)=>word(token)==='DO'&&word(tokens[i+1])==='UPDATE'))events.push([name,'UPDATE']);
  if(replace)events.push([name,'DELETE']);
  return{events,replace};
 }
 if(first==='UPDATE') {
  const replace=word(tokens[1])==='OR'&&word(tokens[2])==='REPLACE',{name}=nameAt(tokens,word(tokens[1])==='OR'?3:1);
  return{events:replace?[[name,'UPDATE'],[name,'DELETE']]:[[name,'UPDATE']],replace};
 }
 if(first==='DELETE'&&word(tokens[1])==='FROM')return{events:[[nameAt(tokens,2).name,'DELETE']],replace:false};
 return fail('unclassified statement: '+tokens.slice(0,3).map(token=>token.text).join(' '));
}
function parseTrigger(tokens,sql,index) {
 let at=2;
 if(word(tokens[at])==='IF')at+=3;
 const named=nameAt(tokens,at);at=named.next;
 if(word(tokens[at])==='BEFORE'||word(tokens[at])==='AFTER')at++;
 else if(word(tokens[at])==='INSTEAD')at+=2;
 const event=word(tokens[at++]);
 if(!['INSERT','UPDATE','DELETE'].includes(event))fail('unreadable trigger event: '+named.text);
 while(at<tokens.length&&word(tokens[at])!=='ON')at++;
 const table=nameAt(tokens,at+1),begin=tokens.findIndex((token,i)=>i>=table.next&&word(token)==='BEGIN');
 if(begin<0||word(tokens.at(-1))!=='END')fail('unreadable trigger body: '+named.text);
 // Body statements end with ";" at parenthesis depth 0; each is classified by its first word.
 const steps=[];let start=begin+1,depth=0;
 for(let i=begin+1;i<tokens.length-1;i++) {
  if(tokens[i].type==='(')depth++;else if(tokens[i].type===')')depth--;
  else if(tokens[i].type===';'&&depth===0){steps.push(stepOf(tokens.slice(start,i)));start=i+1;}
 }
 if(start!==tokens.length-1)fail('trigger body statement without terminator: '+named.text);
 // The trigger keeps its name as stored (sqlite_schema.name); tables are matched in lower case.
 return{name:named.text,table:table.name,event,steps,writes:steps.flatMap(step=>step.events),sql,index};
}
const ACTIONS=['CASCADE','RESTRICT','SET NULL','SET DEFAULT','NO ACTION'];
/** Foreign keys of one CREATE TABLE or ALTER TABLE ... ADD COLUMN statement, with their actions. */
function foreignKeysOf(tokens,child) {
 const keys=[];
 for(let i=0;i<tokens.length;i++) {
  // A constraint that replaces on conflict turns a plain INSERT or UPDATE into a delete as well: not modelled, refused.
  if(word(tokens[i])==='ON'&&word(tokens[i+1])==='CONFLICT'&&word(tokens[i+2])==='REPLACE')fail('table-level ON CONFLICT REPLACE is not modelled: '+child);
  if(word(tokens[i])!=='REFERENCES')continue;
  const parent=nameAt(tokens,i+1),key={child,parent:parent.name,onDelete:'NO ACTION',onUpdate:'NO ACTION'};
  // The clause runs to the next "," or to the ")" that closes the column or table definition.
  for(let at=parent.next,depth=0;at<tokens.length;at++) {
   if(tokens[at].type==='(')depth++;
   else if(tokens[at].type===')'){if(--depth<0)break;}
   else if(tokens[at].type===','&&depth===0)break;
   // A column may carry several REFERENCES clauses: the next one starts a new key, and its actions are its own.
   else if(depth===0&&word(tokens[at])==='REFERENCES')break;
   else if(depth===0&&word(tokens[at])==='ON'&&['DELETE','UPDATE'].includes(word(tokens[at+1]))) {
    const one=word(tokens[at+2]),two=one+' '+word(tokens[at+3]),action=ACTIONS.includes(two)?two:ACTIONS.includes(one)?one:fail('unreadable foreign-key action: '+child);
    key[word(tokens[at+1])==='DELETE'?'onDelete':'onUpdate']=action;
   }
  }
  keys.push(key);
 }
 return keys;
}

/** Tables, triggers, foreign keys and seed statements of an ordered list of schema statements. */
export function analyzeSchema(statements) {
 const relations=new Set(),triggers=[],foreignKeys=[],seeds=[];
 for(const[index,sql]of statements.entries()) {
  const tokens=tokenizeSqlite(sql),first=word(tokens[0]);
  if(first==='CREATE') {
   let at=1;
   while(['UNIQUE','VIRTUAL','TEMP','TEMPORARY'].includes(word(tokens[at])))at++;
   const kind=word(tokens[at++]);
   if(kind==='TRIGGER'){triggers.push(parseTrigger(tokens,sql,index));continue;}
   if(word(tokens[at])==='IF')at+=3;
   if(kind==='INDEX')continue;
   if(kind!=='TABLE'&&kind!=='VIEW')fail('unclassified statement: CREATE '+kind);
   const{name}=nameAt(tokens,at);relations.add(name);
   if(kind==='TABLE'&&word(tokens[1])!=='VIRTUAL')foreignKeys.push(...foreignKeysOf(tokens,name));
  } else if(first==='ALTER'&&word(tokens[1])==='TABLE') {
   const{name}=nameAt(tokens,2);
   if(!relations.has(name)||word(tokens[nameAt(tokens,2).next])!=='ADD')fail('unclassified ALTER: '+name);
   foreignKeys.push(...foreignKeysOf(tokens,name));
  } else {const step=stepOf(tokens);seeds.push({index,writes:step.events,replace:step.replace});}
 }
 const known=name=>relations.has(name)||name.startsWith('sqlite_');
 for(const trigger of triggers)if(!known(trigger.table)||trigger.writes.some(([table])=>!known(table)))fail('trigger names an unknown table: '+trigger.name);
 for(const key of foreignKeys)if(!known(key.parent))fail('foreign key to an unknown table: '+key.child);
 for(const seed of seeds)if(seed.writes.some(([table])=>!known(table)))fail('seed statement writes an unknown table');
 return{relations,triggers,foreignKeys,seeds};
}

/** The events of a trigger's body statements, each with the policy in effect: inherited, or its own REPLACE. */
const bodyEvents=(trigger,replacing=false)=>trigger.steps.flatMap(step=>step.events.map(([table,kind])=>[table,kind,replacing||step.replace]));
/**
 * Everything that follows from `events` ([table, kind, replacing]; `replacing` says a REPLACE
 * policy is in effect for the statement): the triggers fired (except `skip`) and every event caused
 * by a trigger body, a replaced row or a foreign-key action. `caused` does not hold the starting
 * events themselves; `fired` lists each trigger once per policy it was fired under.
 */
function consequences(model,events,skip=new Set()) {
 const seen=new Set(),fired=new Map(),caused=new Map(),queue=[...events];
 const cause=event=>{caused.set(event[0]+'\n'+event[1],[event[0],event[1]]);queue.push(event);};
 while(queue.length) {
  const event=queue.pop(),[table,kind,replacing=false]=event,key=table+'\n'+kind+'\n'+replacing;
  if(seen.has(key))continue;seen.add(key);
  // Under REPLACE an INSERT or UPDATE first deletes the rows it collides with.
  if(replacing&&kind!=='DELETE')cause([table,'DELETE',true]);
  for(const trigger of model.triggers) {
   const id=trigger.name+'\n'+replacing;
   if(trigger.table!==table||trigger.event!==kind||skip.has(trigger.name)||fired.has(id))continue;
   fired.set(id,{trigger,replacing});bodyEvents(trigger,replacing).forEach(cause);
  }
  if(kind==='INSERT')continue;
  for(const foreign of model.foreignKeys) {
   if(foreign.parent!==table)continue;
   const action=kind==='DELETE'?foreign.onDelete:foreign.onUpdate;
   if(action==='CASCADE')cause([foreign.child,kind,replacing]);
   else if(action==='SET NULL'||action==='SET DEFAULT')cause([foreign.child,'UPDATE',replacing]);
  }
 }
 return{fired:[...fired.values()],caused:[...caused.values()]};
}

/**
 * Split the schema statements into those applied before the import and the deferred triggers
 * applied after it. `reachable` lists every trigger the import can still fire, with the
 * copied-table events that follow from it (always none; the function refuses otherwise).
 * `sideWrites` are the events the import causes on tables that are not copied (its receipts, the
 * index it maintains with a chunk, the Auth seed); they are followed like the INSERTs on copied tables.
 * `exempt` names triggers those side writes reach that are allowed to write copied tables, each
 * with its reason. An exempt trigger is not followed. It must exist, must not sit on a copied table
 * (those are deferred, never exempted) and must actually be reached, so a stale exemption is refused.
 */
export function importTriggerPlan(statements,copiedTables,{sideWrites=[],exempt=[]}={}) {
 const model=analyzeSchema(statements),copied=new Set(copiedTables.map(name=>name.toLowerCase()));
 for(const name of copied)if(!model.relations.has(name))fail('copied table is not in the schema: '+name);
 for(const[table,event]of sideWrites)if(!model.relations.has(table)||copied.has(table)||!['INSERT','UPDATE','DELETE'].includes(event))fail('invalid import side write: '+table);
 const copiedEvents=events=>events.filter(([table])=>copied.has(table));
 const deferred=new Set();
 for(const trigger of model.triggers) {
  if(trigger.event!=='INSERT'||!copied.has(trigger.table))continue;
  // The import's own INSERT names no conflict policy, so the trigger's statements run with their own.
  if(copiedEvents(consequences(model,bodyEvents(trigger)).caused.concat(trigger.writes)).length)deferred.add(trigger.name);
 }
 const allowed=new Set();
 for(const item of exempt) {
  const trigger=model.triggers.find(candidate=>candidate.name===item?.trigger);
  if(!trigger||typeof item.reason!=='string'||!item.reason.trim()||copied.has(trigger.table)||deferred.has(trigger.name)||allowed.has(trigger.name))fail('invalid exempt trigger: '+item?.trigger);
  allowed.add(trigger.name);
 }
 const imported=[...[...copied].map(table=>[table,'INSERT']),...sideWrites];
 // Everything the import fires with nothing exempt; an exempt trigger must be among it.
 const unexempted=new Set(consequences(model,imported,deferred).fired.map(item=>item.trigger.name));
 for(const name of allowed)if(!unexempted.has(name))fail('exempt trigger is not reached by the import: '+name);
 const during=consequences(model,imported,new Set([...deferred,...allowed]));
 // Each trigger once, with the copied-table events that follow from it under every policy it was fired with.
 const byName=new Map();
 for(const{trigger,replacing}of during.fired) {
  const entry=byName.get(trigger.name)??{name:trigger.name,table:trigger.table,event:trigger.event,writes:trigger.writes,copiedWrites:[]};
  entry.copiedWrites.push(...copiedEvents(consequences(model,bodyEvents(trigger,replacing),new Set([...deferred,...allowed])).caused.concat(trigger.writes)));
  byName.set(trigger.name,entry);
 }
 const reachable=[...byName.values()].sort((a,b)=>a.name.localeCompare(b.name,'en'));
 if(copiedEvents(during.caused).length||reachable.some(trigger=>trigger.copiedWrites.length))fail('the import can still write a copied table through a trigger or a foreign-key action');
 // Only the row batches are refused, by their own SQL, while a deferred trigger exists. The import's other writes are not
 // guarded that way, so none of them may be able to fire a deferred trigger, not even through an exempt trigger.
 if(consequences(model,sideWrites).fired.some(item=>deferred.has(item.trigger.name)))fail('a deferred trigger can be fired by a side write, which is not guarded');
 // The schema's own seed rows must not depend on a trigger that waits: two steps would then seed differently from one.
 if(consequences(model,model.seeds.flatMap(seed=>seed.writes.map(([table,kind])=>[table,kind,seed.replace]))).fired.some(item=>deferred.has(item.trigger.name)))fail('a seed statement fires a deferred trigger');
 const later=new Set(model.triggers.filter(trigger=>deferred.has(trigger.name)).map(trigger=>trigger.index));
 return{
  deferred:[...deferred].sort((a,b)=>a.localeCompare(b,'en')),exempted:[...allowed].sort((a,b)=>a.localeCompare(b,'en')),reachable,
  importStatements:statements.filter((sql,index)=>!later.has(index)),postImportStatements:statements.filter((sql,index)=>later.has(index)),
 };
}
