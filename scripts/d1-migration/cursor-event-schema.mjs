import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {legacyStatusScope} from './correction-scope.mjs';
export const cursorEventSourceFingerprints={review_create_stream_event:'cd9cd115307d06bf7b3bfdc7877b10cd',review_event_requires_member:'dc2e5784b33106d325edfcd4ff6e8818'};

// Distinct fixed commands share only the invoker operation. Cursor always keeps
// its own live ownership/scope checks; Grok never receives or forges that owner.
function reviewEventSchema(actor,statusScope=legacyStatusScope) {
const table=actor==='cursor'?'app_cursor_event':actor==='scheduled'?'app_scheduled_event':'app_correction_event';
const bytes=actor==='correction'?24576:98304,deadline=actor==='correction'?3000:5000;
const field=path=>`json_extract(request,'$.${path}')`;
const req=path=>`(SELECT ${field(path)} FROM ${table} WHERE id=1)`;
const status=`(SELECT status FROM ${table} WHERE id=1)`,ready=`${status}='ready'`;
const expected=key=>`json_extract(member.value,'$.${key}')`;
const same=`current.event_id IS ${expected('expected_event_id')} AND current.added_reason IS ${expected('expected_added_reason')} AND current.added_at IS ${expected('expected_added_at')}`;
const owner=actor!=='cursor'?'1':`EXISTS(SELECT 1 FROM cursor_review__batches b WHERE b.id=${req('batch')} AND b.owner_id=${req('owner')} AND b.state='running' AND b.lease_until>${clock})`;
const members=`json_each(${req('members')}) member`;
const scope=actor!=='cursor'?'0':`EXISTS(SELECT 1 FROM ${members} WHERE NOT EXISTS(SELECT 1 FROM cursor_review__batches b,json_each(b.stream_ids) allowed WHERE b.id=${req('batch')} AND allowed.value=${expected('stream_id')}))`;
return [
 {id:actor+'-event-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=${bytes}),started_ms INTEGER NOT NULL,final_ms INTEGER,status TEXT NOT NULL DEFAULT 'pending',changed INTEGER NOT NULL DEFAULT 0) STRICT`},
 {id:actor+'-event-apply',sql:`CREATE TRIGGER ${table}_apply AFTER INSERT ON ${table} BEGIN
 SELECT CASE WHEN NOT ${owner} THEN RAISE(ABORT,'Cursor event ownership missing or expired') END;
 UPDATE ${table} SET status=coalesce((SELECT failure FROM(SELECT ${expected('stream_id')} stream_id,
 CASE WHEN NOT(${same}) THEN 'stale' WHEN s.id IS NULL OR ${statusScope===legacyStatusScope?"s.status NOT IN('live','scheduled')":'NOT '+statusScope('s')} OR s.is_hidden<>0 OR c.is_active<>1 OR c.review_status<>'approved' THEN 'out_of_scope' END failure
 FROM ${members} LEFT JOIN public__stream_event_stream current ON current.stream_id=${expected('stream_id')} LEFT JOIN public__stream s ON s.id=${expected('stream_id')} LEFT JOIN public__channel c ON c.id=s.channel_id) WHERE failure IS NOT NULL ORDER BY stream_id LIMIT 1),'pending') WHERE id=1;
 INSERT INTO public__stream_event(id,slug,title,event_tag,detection_method,starts_at,ends_at)
 SELECT ${field('event.id')},${field('event.slug')},${field('event.title')},${field('event.event_tag')},${field('event.detection_method')},${field('event.starts_at')},${field('event.ends_at')} FROM ${table} WHERE id=1 AND status='pending' ON CONFLICT DO NOTHING;
 UPDATE ${table} SET status=CASE WHEN changes()=1 THEN 'ready' ELSE 'conflict' END WHERE id=1 AND status='pending';
 SELECT CASE WHEN ${ready} AND ${scope} THEN RAISE(ABORT,'Cursor event member outside active ownership') END;
 UPDATE public__stream_event_stream SET event_id=${req('event.id')},added_reason='manual:grok-review',added_at=${clock}
 WHERE ${ready} AND public__stream_event_stream.stream_id IN(SELECT ${expected('stream_id')} FROM ${members} WHERE ${expected('expected_event_id')} IS NOT NULL)
 AND EXISTS(SELECT 1 FROM ${members} WHERE ${expected('stream_id')}=public__stream_event_stream.stream_id AND ${same.replaceAll('current.','public__stream_event_stream.')});
 UPDATE ${table} SET changed=changed+changes() WHERE id=1 AND status='ready';
 INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason)
 SELECT ${expected('stream_id')},${req('event.id')},'manual:grok-review' FROM ${members} WHERE ${ready} AND ${expected('expected_event_id')} IS NULL ON CONFLICT(stream_id) DO NOTHING;
 UPDATE ${table} SET changed=changed+changes() WHERE id=1 AND status='ready';
 SELECT CASE WHEN ${ready} AND((SELECT changed FROM ${table} WHERE id=1)<>json_array_length(${req('members')}) OR NOT EXISTS(SELECT 1 FROM public__stream_event_stream WHERE event_id=${req('event.id')})) THEN RAISE(ABORT,'Event membership changed during review') END;
 UPDATE ${table} SET status='applied' WHERE id=1 AND status='ready';END`},
 {id:actor+'-event-finish',sql:`CREATE TRIGGER ${table}_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NOT ${owner} OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+${deadline} OR NEW.status NOT IN('applied','stale','out_of_scope','conflict') THEN RAISE(ABORT,'Cursor event expired or incomplete') END;
 DELETE FROM ${table} WHERE id=NEW.id;END`},
];

}
export const cursorEventSchemaStatements=reviewEventSchema('cursor');
export const correctionEventSchemaStatements=reviewEventSchema('correction');
/** The corrections writer's event creation with a wider status scope (Cursor and scheduled stay live/scheduled). */
export const correctionEventScopedStatements=statusScope=>reviewEventSchema('correction',statusScope);
export const scheduledEventSchemaStatements=reviewEventSchema('scheduled');
