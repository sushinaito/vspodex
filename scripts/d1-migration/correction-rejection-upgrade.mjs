import {createHash} from 'node:crypto';
import {correctionStatusScope} from './correction-scope.mjs';
import {correctionToolScopedStatements} from './correction-tools-schema.mjs';

/** The collaborator apply trigger before (the seven-day ended scope, installed
 * by release #1473) and after (plus pure rejections: an existing chip whose
 * links stay the same may always be rejected). */
const applyOf=options=>{
 const row=correctionToolScopedStatements(correctionStatusScope,options).find(r=>r.id==='correction-tool-apply');
 if(!row)throw Error('Collaborator apply trigger missing');
 return row.sql.trim();
};
const literal=s=>"'"+s.replaceAll("'","''")+"'";
const sha=s=>createHash('sha256').update(s).digest('hex');

/** One file for `wrangler d1 execute --remote --file`: a guard that aborts
 * unless the trigger holds its exact released text and no corrections command
 * is in flight, then DROP/CREATE. A rerun after success is refused by the
 * guard. Remote file import is atomic: a server-side SQL failure
 * preserves the prior triggers. If the client loses the result, run the readback
 * (via --command) to learn the installed state; a retry after an unobserved
 * success is refused by the exact-predecessor guard. If an apply trigger were
 * ever absent (a separate manual action or schema problem), the retained finish
 * trigger refuses pending commands, so corrections fail closed (the dispatcher
 * then latches as an unknown outcome); this upgrade intentionally refuses that
 * state, which needs a separately reviewed repair. */
export function buildCorrectionRejectionUpgrade() {
 const previous=applyOf({}),next=applyOf({pureRejection:true}),name='app_correction_tool_apply';
 if(previous===next||!previous.startsWith(`CREATE TRIGGER ${name} `)||!next.startsWith(`CREATE TRIGGER ${name} `))throw Error('Unexpected collaborator trigger');
 const triggers=Object.freeze([Object.freeze({name,previous:Object.freeze([previous]),next})]);
 const checks=[
  `(SELECT sql FROM sqlite_master WHERE type='trigger' AND name=${literal(name)}) IN(${literal(previous)})`,
  ...['app_correction_tool','app_correction_classification','app_correction_event'].map(table=>`NOT EXISTS(SELECT 1 FROM ${table})`),
 ];
 const guard=`SELECT CASE WHEN ${checks.join(' AND ')} THEN 1 ELSE json('correction_rejection_upgrade_refused') END`;
 const statements=[guard,`DROP TRIGGER ${name}`,next];
 // Statements end at the semicolon: no trailing newline is stored with the text.
 const file=statements.map(s=>s+';').join('\n')+'\n';
 const readback=`SELECT json_group_object(name,sql IS ${literal(next)}) installed FROM sqlite_master WHERE type='trigger' AND name=${literal(name)}`;
 return Object.freeze({triggers,statements:Object.freeze(statements),file,fileSha256:sha(file),readback});
}

/** True only when the collaborator trigger holds the upgraded text. */
export function correctionRejectionInstalled(upgrade,row) {
 const installed=typeof row?.installed==='string'?JSON.parse(row.installed):null;
 return !!installed&&upgrade.triggers.every(t=>installed[t.name]===1)&&Object.keys(installed).length===upgrade.triggers.length;
}

if(import.meta.url===`file://${process.argv[1]}`){
 const upgrade=buildCorrectionRejectionUpgrade(),[,,command,out]=process.argv;
 if(command==='file'&&out){(await import('node:fs')).writeFileSync(out,upgrade.file);console.log(JSON.stringify({file:out,sha256:upgrade.fileSha256,triggers:upgrade.triggers.map(t=>t.name)}));}
 else if(command==='readback'&&out){(await import('node:fs')).writeFileSync(out,upgrade.readback+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node correction-rejection-upgrade.mjs file|readback <out.sql>');process.exit(2);}
}
