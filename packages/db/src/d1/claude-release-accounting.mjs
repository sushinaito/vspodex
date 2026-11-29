/** Only a selected native current-acceptance intent classifies a new release run.
 * Callers cannot supply a release flag, class, or replacement budget. */
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)",day=`strftime('%Y-%m-%d',${clock}/1000,'unixepoch')`;
export const claudeReleaseSelected=p=>`EXISTS(SELECT 1 FROM app_review_claude_release_baseline WHERE id=1) AND EXISTS(SELECT 1 FROM app_review_claude_acceptance_state c JOIN _d1_import_state i ON i.id=1 AND i.snapshot_id=c.snapshot_id AND i.catalog_hash=c.catalog_hash WHERE c.id=1 AND c.state='selected' AND c.query_count=1 AND c.process_nonce IS NOT NULL AND c.seal_receipt_hash IS NOT NULL AND c.logical_run_id=${p}.run_id AND c.worker_id=${p}.worker_id AND c.generation=${p}.generation AND c.source_hash=${p}.source_hash AND c.run_deadline_ms=${p}.deadline_ms AND c.run_deadline_ms>${clock} AND ${p}.role='batch' AND ${p}.trigger='immediate' AND ${p}.slot_ms IS NULL)`;
export const claudeReleaseMember=p=>`EXISTS(SELECT 1 FROM app_review_claude_release_runs r WHERE r.run_id=${p}.run_id AND r.worker_id=${p}.worker_id AND r.generation=${p}.generation AND r.source_hash=${p}.source_hash)`;
export const claudeReleaseRolling=`COALESCE((SELECT sum(charged_micro_usd) FROM app_review_claude_release_days WHERE day BETWEEN date(${clock}/1000,'unixepoch','-30 days') AND ${day}),0)+COALESCE((SELECT sum(charged_micro_usd) FROM app_review_claude_release_external WHERE day BETWEEN date(${clock}/1000,'unixepoch','-30 days') AND ${day}),0)`;
export function withClaudeReleaseBudgetGuards(sql,p){
 if(!['p','NEW'].includes(p))throw Error('Invalid release SQL alias');
 const begin=`CASE WHEN s.day=${day} THEN s.begins ELSE 0 END<128`;
 const daily=`CASE WHEN s.day=${day} THEN s.attempts ELSE 0 END<128 AND CASE WHEN s.day=${day} THEN s.request_bytes ELSE 0 END+${p}.request_bytes<=16777216 AND CASE WHEN s.day=${day} THEN s.day_reserved_micro_usd+s.day_charged_micro_usd ELSE 0 END+4040960<=10000000`;
 let out=sql.replaceAll(begin,`((${claudeReleaseSelected(p)}) OR ${begin})`).replaceAll(daily,`((${claudeReleaseMember(p)}) OR (${daily}))`);
 if(sql.includes('s.held_micro_usd+4040960+'))out=out.replaceAll('s.held_micro_usd+4040960+',`s.held_micro_usd+4040960+${claudeReleaseRolling}+`);
 if(out===sql)throw Error('Missing fixed release budget guard');return out;
}
