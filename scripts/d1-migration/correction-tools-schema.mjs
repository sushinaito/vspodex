import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {legacyStatusScope} from './correction-scope.mjs';
const table='app_correction_tool',revisions='app_correction_revision';
const arg=key=>`json_extract(request,'$.${key}')`,req=key=>`(SELECT ${arg(key)} FROM ${table} WHERE id=1)`;
const status=`(SELECT status FROM ${table} WHERE id=1)`,pending=`${status}='pending'`;
const hostFor=scope=>`SELECT s.channel_id,r.host_revision FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN ${revisions} r ON r.stream_id=s.id WHERE s.id=${req('stream_id')} AND ${scope('s')} AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'`;
const host=hostFor(legacyStatusScope);
const chip=`SELECT matched_channel_id,external_streamer_id,review_status FROM public__stream_collaborator WHERE stream_id=${req('stream_id')} AND raw_name=${req('raw_name')}`;
const chipField=name=>`(SELECT ${name} FROM (${chip}))`;
const sameChip=prefix=>['matched_channel_id','external_streamer_id','review_status'].map(k=>`${chipField(k)} IS ${req(prefix+'.'+k)}`).join(' AND ');
const hasChip=`EXISTS(${chip})`;
const currentMember=`SELECT event_id,added_reason,added_at FROM public__stream_event_stream WHERE stream_id=${req('stream_id')}`;
const memberField=k=>`(SELECT ${k} FROM (${currentMember}))`;
const sameMember=['event_id','added_reason','added_at'].map(k=>`${memberField(k)} IS ${req('expected.expected_'+k)}`).join(' AND ');
const token='lower(hex(randomblob(16)))';
// Private current-source mismatch is a known no-effect CAS outcome. Original
// ownership is checked separately by the Claude-only authority triggers.
const staleGuardFor=host=>`json_type(request,'$._claude')IS NOT NULL AND(NOT EXISTS(${host}) OR(SELECT host_revision FROM (${host})) IS NOT ${req('host_revision')} OR(SELECT status FROM public__stream WHERE id=${req('stream_id')}) IS NOT ${arg('_claude.phase')})`;
export const claudeCorrectionInitialStaleGuard=staleGuardFor(host);
/** The scope-bearing write triggers. The legacy export keeps live/scheduled
 * (the reviewed v0 baseline); correction-ended-scope-upgrade.mjs installs the
 * seven-day ended scope over it. */
// A pure rejection: an existing chip, unchanged links, review_status -> rejected.
// It never creates a link or a duplicate and is reversible, so the checks for
// new links (host, identity approval, duplicates) do not apply to it.
const pureRejection=`(${arg('value.review_status')}='rejected' AND ${hasChip} AND lower(${arg('value.matched_channel_id')}) IS lower(${arg('expected.matched_channel_id')}) AND lower(${arg('value.external_streamer_id')}) IS lower(${arg('expected.external_streamer_id')}))`;
const scopedApply=(host,options={})=>{const link=cond=>options.pureRejection?`NOT ${pureRejection} AND(${cond})`:cond;return[
 {id:'correction-tool-apply',sql:`CREATE TRIGGER app_correction_tool_apply AFTER INSERT ON ${table} BEGIN
 UPDATE ${table} SET status=CASE WHEN ${staleGuardFor(host)} THEN 'stale' WHEN NOT EXISTS(${host}) THEN 'out_of_scope' WHEN(SELECT host_revision FROM (${host})) IS NOT ${req('host_revision')} THEN 'stale' ELSE 'pending' END WHERE id=1;
 UPDATE ${table} SET status=CASE
 WHEN ${link(`(lower(${arg('value.matched_channel_id')}) IS NOT NULL)=(lower(${arg('value.external_streamer_id')}) IS NOT NULL) OR lower(${arg('value.matched_channel_id')})=(SELECT channel_id FROM (${host}))`)} THEN 'invalid_identity'
 WHEN ${link(`NOT(CASE WHEN lower(${arg('value.matched_channel_id')}) IS NOT NULL THEN EXISTS(SELECT 1 FROM public__channel WHERE id=lower(${arg('value.matched_channel_id')}) AND is_active=1 AND review_status='approved') ELSE EXISTS(SELECT 1 FROM public__external_streamer WHERE id=lower(${arg('value.external_streamer_id')}) AND review_status='approved') END)`)} THEN 'identity_not_approved'
 WHEN lower(${arg('value.external_streamer_id')}) IS NOT NULL AND ${arg('value.review_status')}<>'approved' AND NOT(${arg('value.review_status')}='rejected' AND ${hasChip} AND lower(${arg('value.matched_channel_id')}) IS ${arg('expected.matched_channel_id')} AND lower(${arg('value.external_streamer_id')}) IS ${arg('expected.external_streamer_id')}) THEN 'external_removal_requires_operator'
 WHEN (${hasChip}<>(${arg('expected')} IS NOT NULL)) OR NOT(${sameChip('expected')}) THEN 'stale'
 WHEN ${hasChip} AND ${sameChip('value')} THEN 'unchanged'
 WHEN ${link(`EXISTS(SELECT 1 FROM public__stream_collaborator WHERE stream_id=${arg('stream_id')} AND raw_name<>${arg('raw_name')} AND(external_streamer_id IS NOT NULL OR review_status<>'rejected') AND(matched_channel_id=lower(${arg('value.matched_channel_id')}) OR external_streamer_id=lower(${arg('value.external_streamer_id')})))`)} THEN 'already_linked'
 WHEN NOT ${hasChip} AND ${arg('value.review_status')}<>'approved' THEN 'invalid_new_chip' ELSE 'pending' END
 WHERE id=1 AND tool='review_collaborator' AND status='pending';
 UPDATE public__stream_collaborator SET matched_channel_id=lower(${req('value.matched_channel_id')}),external_streamer_id=lower(${req('value.external_streamer_id')}),review_status=${req('value.review_status')}
 WHERE ${pending} AND(SELECT tool FROM ${table} WHERE id=1)='review_collaborator' AND stream_id=${req('stream_id')} AND raw_name=${req('raw_name')};
 UPDATE ${table} SET changed=changes() WHERE id=1 AND tool='review_collaborator' AND status='pending';
 INSERT INTO public__stream_collaborator(stream_id,raw_name,matched_channel_id,external_streamer_id,confidence,review_status,source)
 SELECT ${arg('stream_id')},${arg('raw_name')},lower(${arg('value.matched_channel_id')}),lower(${arg('value.external_streamer_id')}),1,'approved','manual:grok-review' FROM ${table} WHERE id=1 AND tool='review_collaborator' AND status='pending' AND changed=0 ON CONFLICT(stream_id,raw_name) DO NOTHING;
 UPDATE ${table} SET changed=changed+changes(),status=CASE WHEN changed+changes()=1 THEN 'applied' ELSE 'stale' END WHERE id=1 AND tool='review_collaborator' AND status='pending';
 UPDATE ${table} SET status=CASE WHEN length(CAST(${memberField('added_reason')} AS BLOB))>200 THEN 'oversized_membership'
 WHEN NOT(${sameMember}) THEN 'stale' WHEN ${memberField('event_id')} IS ${arg('event_id')} THEN 'unchanged'
 WHEN ${arg('event_id')} IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public__stream_event WHERE id=${arg('event_id')}) THEN 'missing_event' ELSE 'pending' END WHERE id=1 AND tool='review_event_membership' AND status='pending';
 UPDATE public__stream_event_stream SET event_id=${req('event_id')},added_reason='manual:grok-review',added_at=${clock}
 WHERE ${pending} AND(SELECT tool FROM ${table} WHERE id=1)='review_event_membership' AND ${req('event_id')} IS NOT NULL AND stream_id=${req('stream_id')};
 UPDATE ${table} SET changed=changes() WHERE id=1 AND tool='review_event_membership' AND status='pending';
 INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason)
 SELECT ${arg('stream_id')},${arg('event_id')},'manual:grok-review' FROM ${table} WHERE id=1 AND tool='review_event_membership' AND status='pending' AND changed=0 AND ${arg('event_id')} IS NOT NULL ON CONFLICT(stream_id) DO NOTHING;
 UPDATE ${table} SET changed=changed+changes() WHERE id=1 AND tool='review_event_membership' AND status='pending';
 DELETE FROM public__stream_event_stream WHERE ${pending} AND(SELECT tool FROM ${table} WHERE id=1)='review_event_membership' AND ${req('event_id')} IS NULL AND stream_id=${req('stream_id')};
 UPDATE ${table} SET changed=changed+changes(),status=CASE WHEN changed+changes()=1 THEN 'applied' ELSE 'stale' END WHERE id=1 AND tool='review_event_membership' AND status='pending';END`},
 {id:'correction-tool-finish',sql:`CREATE TRIGGER app_correction_tool_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NEW.final_ms>=NEW.started_ms+3000 OR NEW.status='pending' OR NEW.changed NOT IN(0,1) THEN RAISE(ABORT,'Correction tool expired or incomplete') END;
 SELECT CASE WHEN NEW.status='applied' AND NOT EXISTS(SELECT 1 FROM (${host}) WHERE host_revision=${req('host_revision')}) THEN RAISE(ABORT,'Host changed; correction rolled back') END;
 DELETE FROM ${table} WHERE id=NEW.id;END`},
];};
export const correctionToolScopedStatements=(scope,options={})=>scopedApply(hostFor(scope),options);
export const correctionToolSchemaStatements=[
 {id:'correction-revisions',sql:`CREATE TABLE ${revisions}(stream_id TEXT PRIMARY KEY NOT NULL REFERENCES public__stream(id) ON DELETE CASCADE ON UPDATE CASCADE,host_revision TEXT NOT NULL CHECK(length(host_revision)=32),classification_revision TEXT CHECK(length(classification_revision)=32)) STRICT`},
 {id:'correction-host-insert',sql:`CREATE TRIGGER app_correction_host_insert AFTER INSERT ON public__stream BEGIN INSERT INTO ${revisions}(stream_id,host_revision)VALUES(NEW.id,${token});END`},
 {id:'correction-tool-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),tool TEXT NOT NULL CHECK(tool IN('review_collaborator','review_event_membership')),request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=16384),started_ms INTEGER NOT NULL,final_ms INTEGER,status TEXT NOT NULL DEFAULT 'pending',changed INTEGER NOT NULL DEFAULT 0) STRICT`},
 ...scopedApply(host),
];
const hostColumns=['title','description','thumbnail_url','status','scheduled_start_at','actual_start_at','actual_end_at'];
correctionToolSchemaStatements.push({id:'correction-host-update',sql:`CREATE TRIGGER app_correction_host_update AFTER UPDATE OF ${hostColumns.join(',')} ON public__stream WHEN ${hostColumns.map(c=>`OLD.${c} IS NOT NEW.${c}`).join(' OR ')} BEGIN UPDATE ${revisions} SET host_revision=${token} WHERE stream_id=NEW.id;END`});
const classificationColumns=['stream_id','stream_type','game_canonical','resolved_topic_slug','confidence','model','raw_json','classified_at'];
for(const op of ['INSERT','UPDATE','DELETE'])correctionToolSchemaStatements.push({id:'correction-classification-'+op.toLowerCase(),sql:`CREATE TRIGGER app_correction_classification_${op.toLowerCase()} AFTER ${op}${op==='UPDATE'?' OF '+classificationColumns.join(','):''} ON public__stream_classification${op==='UPDATE'?' WHEN '+classificationColumns.map(c=>`OLD.${c} IS NOT NEW.${c}`).join(' OR '):''} BEGIN
 ${op==='INSERT'?'':`UPDATE ${revisions} SET classification_revision=NULL WHERE stream_id=OLD.stream_id${op==='UPDATE'?' AND OLD.stream_id<>NEW.stream_id':''};`}
 ${op==='DELETE'?'':`UPDATE ${revisions} SET classification_revision=${token} WHERE stream_id=NEW.stream_id;`}END`});

// Installed only by the Claude v0 installer after its authority sidecars.
// The legacy correction schema remains usable without any Claude tables.
const claudeClock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const privateArg=k=>`json_extract(NEW.request,'$._claude.${k}')`;
const privateTupleValid=`json_type(NEW.request,'$._claude')='object' AND(SELECT count(*)FROM json_each(NEW.request,'$._claude'))=12 AND json_type(NEW.request,'$._claude.deadlineMs')='integer' AND NEW.tool='review_collaborator' AND json_extract(NEW.request,'$.stream_id')=${privateArg('streamId')} AND json_extract(NEW.request,'$.host_revision')=${privateArg('hostRevision')} AND ${privateArg('phase')}IN('scheduled','live')`;
const claudeAuthority=`(${privateTupleValid}) AND ${claudeClock}>=NEW.started_ms AND ${claudeClock}<${privateArg('deadlineMs')}
 AND EXISTS(SELECT 1 FROM app_review_worker_control c WHERE c.role='batch'AND c.enabled=1 AND c.worker_id=${privateArg('workerId')}AND c.generation=${privateArg('generation')}AND c.source_hash=${privateArg('sourceHash')})
 AND EXISTS(SELECT 1 FROM _d1_import_state i WHERE i.id=1 AND i.snapshot_id=${privateArg('snapshotId')}AND i.catalog_hash=${privateArg('catalogHash')})
 AND EXISTS(SELECT 1 FROM app_review_claude_state s WHERE s.id=1 AND s.active_run_id=${privateArg('logicalRunId')}AND s.last_ms<=${claudeClock})
 AND EXISTS(SELECT 1 FROM app_review_claude_runs r WHERE r.run_id=${privateArg('logicalRunId')}AND r.role='batch'AND r.state='running'AND r.kernel_run_id=${privateArg('runId')}AND r.owner_id=${privateArg('ownerId')}AND r.worker_id=${privateArg('workerId')}AND r.generation=${privateArg('generation')}AND r.source_hash=${privateArg('sourceHash')}AND r.started_ms<=${claudeClock}AND r.deadline_ms=${privateArg('deadlineMs')})
 AND EXISTS(SELECT 1 FROM app_review_claude_lifecycle_runs r WHERE r.run_id=${privateArg('runId')}AND r.logical_run_id=${privateArg('logicalRunId')}AND r.owner_id=${privateArg('ownerId')}AND r.worker_id=${privateArg('workerId')}AND r.generation=${privateArg('generation')}AND r.source_hash=${privateArg('sourceHash')}AND r.state='running'AND r.started_ms<=${claudeClock}AND r.lease_until=${privateArg('deadlineMs')})
 AND EXISTS(SELECT 1 FROM app_review_claude_lifecycle_cases h WHERE h.run_id=${privateArg('runId')}AND h.stream_id=${privateArg('streamId')}AND h.phase=${privateArg('phase')}AND h.state='active'AND h.host_revision=${privateArg('hostRevision')})`;
const claudeCurrentSource=`EXISTS(SELECT 1 FROM public__stream s JOIN app_correction_revision r ON r.stream_id=s.id JOIN public__channel c ON c.id=s.channel_id WHERE s.id=${privateArg('streamId')}AND r.host_revision=${privateArg('hostRevision')}AND s.status=${privateArg('phase')}AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved')`;
export const claudeCorrectionAuthoritySchemaStatements=Object.freeze([
 {id:'claude-correction-original-admit',sql:`CREATE TRIGGER app_claude_correction_original_admit BEFORE INSERT ON ${table} WHEN json_type(NEW.request,'$._claude')IS NOT NULL BEGIN SELECT CASE WHEN NOT coalesce((${claudeAuthority}),0)THEN RAISE(ABORT,'claude_correction_original_authority_denied')END;END`},
 {id:'claude-correction-original-final',sql:`CREATE TRIGGER app_claude_correction_original_final BEFORE UPDATE OF final_ms ON ${table} WHEN json_type(NEW.request,'$._claude')IS NOT NULL BEGIN SELECT CASE WHEN NOT coalesce((${claudeAuthority})AND((${claudeCurrentSource})OR NEW.status='stale'AND NEW.changed=0 AND NOT(${claudeCurrentSource})),0)THEN RAISE(ABORT,'claude_correction_original_authority_denied')END;END`},
].map(Object.freeze));
