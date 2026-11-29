import {createHash} from 'node:crypto';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
import {correctionStatusScope,legacyStatusScope} from './correction-scope.mjs';
import {correctionToolScopedStatements} from './correction-tools-schema.mjs';
import {correctionClassificationScopedStatements} from './correction-classification-schema.mjs';
import {correctionEventScopedStatements} from './cursor-event-schema.mjs';

/** The scope-bearing corrections triggers, before (live/scheduled) and after
 * (plus streams ended within seven days). Cursor and scheduled writers keep
 * their own triggers unchanged. */
const scoped=scope=>[
 ...correctionToolScopedStatements(scope),
 ...correctionClassificationScopedStatements(scope),
 ...correctionEventScopedStatements(scope).filter(row=>row.id==='correction-event-apply'),
];
const literal=s=>"'"+s.replaceAll("'","''")+"'";
const triggerName=sql=>{const m=/^CREATE TRIGGER ([a-z0-9_]+) /.exec(sql);if(!m)throw Error('Unexpected scoped statement');return m[1];};
const sha=s=>createHash('sha256').update(s).digest('hex');

/** One file for `wrangler d1 execute --remote --file`: a guard that aborts
 * unless every trigger still holds its exact reviewed legacy text (raw, or the
 * REST case-compatible form the v0 installer used) and no corrections command
 * is in flight, then DROP/CREATE for each trigger. A rerun after success is
 * refused by the guard. Remote file import is atomic: a server-side SQL failure
 * preserves the prior triggers. If the client loses the result, run the readback
 * (via --command) to learn the installed state; a retry after an unobserved
 * success is refused by the exact-predecessor guard. If an apply trigger were
 * ever absent (a separate manual action or schema problem), the retained finish
 * trigger refuses pending commands, so corrections fail closed (the dispatcher
 * then latches as an unknown outcome); this upgrade intentionally refuses that
 * state, which needs a separately reviewed repair. */
export function buildCorrectionEndedScopeUpgrade() {
 const before=scoped(legacyStatusScope),after=scoped(correctionStatusScope);
 if(before.length!==5||after.length!==5)throw Error('Unexpected scoped trigger count');
 const triggers=before.map((row,i)=>{
  const name=triggerName(row.sql.trim()),next=after[i].sql.trim();
  if(triggerName(next)!==name||next===row.sql.trim())throw Error('Scoped trigger mismatch: '+name);
  return Object.freeze({name,previous:Object.freeze([...new Set([row.sql.trim(),d1TriggerCaseCompatibility(row.sql).sql.trim()])]),next});
 });
 const checks=[
  ...triggers.map(t=>`(SELECT sql FROM sqlite_master WHERE type='trigger' AND name=${literal(t.name)}) IN(${t.previous.map(literal).join(',')})`),
  ...['app_correction_tool','app_correction_classification','app_correction_event'].map(table=>`NOT EXISTS(SELECT 1 FROM ${table})`),
 ];
 const guard=`SELECT CASE WHEN ${checks.join(' AND ')} THEN 1 ELSE json('correction_ended_scope_upgrade_refused') END`;
 const statements=[guard,...triggers.flatMap(t=>[`DROP TRIGGER ${t.name}`,t.next])];
 // Statements end at the semicolon: no trailing newline is stored with the text.
 const file=statements.map(s=>s+';').join('\n')+'\n';
 const readback=`SELECT json_group_object(name,CASE ${triggers.map(t=>`WHEN name=${literal(t.name)} THEN sql IS ${literal(t.next)}`).join(' ')} END) installed FROM sqlite_master WHERE type='trigger' AND name IN(${triggers.map(t=>literal(t.name)).join(',')})`;
 return Object.freeze({triggers:Object.freeze(triggers),statements:Object.freeze(statements),file,fileSha256:sha(file),readback});
}

/** True only when all five triggers hold the upgraded text. */
export function correctionEndedScopeInstalled(upgrade,row) {
 const installed=typeof row?.installed==='string'?JSON.parse(row.installed):null;
 return !!installed&&upgrade.triggers.every(t=>installed[t.name]===1)&&Object.keys(installed).length===upgrade.triggers.length;
}

if(import.meta.url===`file://${process.argv[1]}`){
 const upgrade=buildCorrectionEndedScopeUpgrade(),[,,command,out]=process.argv;
 if(command==='file'&&out){(await import('node:fs')).writeFileSync(out,upgrade.file);console.log(JSON.stringify({file:out,sha256:upgrade.fileSha256,triggers:upgrade.triggers.map(t=>t.name)}));}
 else if(command==='readback'&&out){(await import('node:fs')).writeFileSync(out,upgrade.readback+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node correction-ended-scope-upgrade.mjs file|readback <out.sql>');process.exit(2);}
}
