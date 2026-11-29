import {cursorWriterSchemaStatements} from './cursor-writer-schema.mjs';
import {cursorDispatchSchemaStatements} from './cursor-review-dispatch-schema.mjs';
import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {liveShift as shift} from './external-live-observation-schema.mjs';
import ports from './schema-ports.json' with {type:'json'};
export const cursorReviewSourceFingerprints={assert_owner:'de089cd0db2e39a3ce1e79c7aecac71b',claim_batch:'79c570156a4b894cfbe7a75a5f81e9c4',dispatch_ready:'22b2ec5a91b2e13e02fda3a6d23a509f',enqueue_stream:'6faf2be7fee46568f9aebf4411d967cb',finish_batch:'6f327011d1c6a9b8ab2bb2d7c4ec1663',guard_write:'3cdd91e8bbbd9720f65256f63fd09522'};
const capture='app_cursor_capture',groups='cursor_review__groups';
const req=field=>`(SELECT ${field} FROM ${capture} WHERE id=1)`;
const has=(array,value)=>`EXISTS(SELECT 1 FROM json_each(${array}) item WHERE item.value=${value})`;
const subset=(left,right)=>`NOT EXISTS(SELECT 1 FROM json_each(${left}) lhs WHERE NOT EXISTS(SELECT 1 FROM json_each(${right}) rhs WHERE rhs.value=lhs.value))`;
const uuid=ports.defaults['gen_random_uuid()'];
const already=`${has('g.live_ids',req('stream_id'))}`;
const expected=`(SELECT json_group_array(id) FROM(SELECT id FROM(
 SELECT ${req('stream_id')} id UNION SELECT s.id FROM public__stream_event_stream ses CROSS JOIN public__stream s ON s.id=ses.stream_id
 WHERE substr(${req('group_key')},1,6)='event:' AND ses.event_id=substr(${req('group_key')},7) AND s.is_hidden=0 AND s.status IN('live','scheduled') AND s.actual_end_at IS NULL
 AND coalesce(s.scheduled_start_at,s.actual_start_at) BETWEEN ${shift(req('anchor'),'-10 minutes')} AND ${shift(req('anchor'),'+10 minutes')}
 AND NOT EXISTS(SELECT 1 FROM ${groups} owned WHERE ${has('owned.stream_ids','s.id')}) LIMIT 65) ORDER BY id))`;
const groupColumns='id,group_key,anchor_at,stream_ids,live_ids,covered_ids,ready_at,created_at,runs,blocked';
const enabled="EXISTS(SELECT 1 FROM app_cursor_control WHERE id=1 AND capture_enabled=1) AND coalesce((SELECT mode FROM cursor_review__config WHERE id=1),'disabled')<>'disabled'";
/** Capture remains off during restore, even when imported source config is active.
 * Activation must explicitly enable it only after import/cutover verification.
 */
export const cursorReviewSchemaStatements=[
 {id:'cursor-capture-control',sql:'CREATE TABLE app_cursor_control(id INTEGER PRIMARY KEY CHECK(id=1),capture_enabled INTEGER NOT NULL CHECK(capture_enabled IN(0,1))) STRICT'},
 {id:'cursor-capture-control-off',sql:'INSERT INTO app_cursor_control(id,capture_enabled)VALUES(1,0)'},
 {id:'cursor-capture-context',sql:`CREATE TABLE ${capture}(id INTEGER PRIMARY KEY CHECK(id=1),stream_id TEXT NOT NULL,anchor TEXT,group_key TEXT,group_id TEXT,expected TEXT) STRICT`},
 {id:'cursor-capture-apply',sql:`CREATE TRIGGER app_cursor_capture_apply AFTER INSERT ON ${capture} BEGIN
 UPDATE ${capture} SET anchor=coalesce((SELECT scheduled_start_at FROM public__stream WHERE id=NEW.stream_id),(SELECT actual_start_at FROM public__stream WHERE id=NEW.stream_id),${clock}),
 group_key=coalesce((SELECT group_key FROM ${groups} WHERE ${has('stream_ids','NEW.stream_id')} ORDER BY created_at DESC,id LIMIT 1),(SELECT 'event:'||event_id FROM public__stream_event_stream WHERE stream_id=NEW.stream_id),'stream:'||NEW.stream_id) WHERE id=1;
 UPDATE ${capture} SET anchor=coalesce((SELECT actual_start_at FROM public__stream WHERE id=NEW.stream_id),${clock}) WHERE id=1 AND anchor NOT BETWEEN ${shift(clock,'-6 hours')} AND ${shift(clock,'+6 hours')};
 UPDATE ${capture} SET group_id=(SELECT g.id FROM ${groups} g WHERE ${has('g.stream_ids','NEW.stream_id')} OR(g.group_key=${req('group_key')} AND g.anchor_at BETWEEN ${shift(req('anchor'),'-10 minutes')} AND ${shift(req('anchor'),'+10 minutes')}) ORDER BY ${has('g.stream_ids','NEW.stream_id')} DESC,g.created_at,g.id LIMIT 1) WHERE id=1;
 INSERT INTO ${groups}(${groupColumns}) SELECT ${uuid},${req('group_key')},${req('anchor')},json_array(NEW.stream_id),json_array(NEW.stream_id),'[]',${shift(clock,'+90 seconds')},${clock},0,'group_limit'
 FROM ${groups} g WHERE g.id=${req('group_id')} AND NOT ${already} AND NOT ${has('g.stream_ids','NEW.stream_id')} AND json_array_length(g.stream_ids)=64;
 UPDATE ${groups} SET stream_ids=CASE WHEN ${has(groups+'.stream_ids','NEW.stream_id')} THEN ${groups}.stream_ids ELSE json_insert(${groups}.stream_ids,'$[#]',NEW.stream_id) END,
 live_ids=json_insert(${groups}.live_ids,'$[#]',NEW.stream_id),ready_at=CASE WHEN ${subset(groups+'.live_ids',groups+'.covered_ids')} THEN ${shift(clock,'+90 seconds')} ELSE ${groups}.ready_at END
 WHERE ${groups}.id=${req('group_id')} AND NOT ${has(groups+'.live_ids',req('stream_id'))} AND(${has(groups+'.stream_ids','NEW.stream_id')} OR json_array_length(${groups}.stream_ids)<64);
 UPDATE ${capture} SET expected=${expected} WHERE id=1 AND group_id IS NULL;
 INSERT INTO ${groups}(${groupColumns}) SELECT ${uuid},group_key,anchor,
 CASE WHEN json_array_length(expected)>64 THEN json_array(NEW.stream_id) ELSE expected END,
 CASE WHEN json_array_length(expected)>64 THEN json_array(NEW.stream_id) ELSE coalesce((SELECT json_group_array(id) FROM(SELECT s.id FROM json_each(expected) member CROSS JOIN public__stream s ON s.id=member.value WHERE s.status='live' AND s.is_hidden=0 ORDER BY s.id)),json_array(NEW.stream_id)) END,
 '[]',${shift(clock,'+90 seconds')},${clock},0,CASE WHEN json_array_length(expected)>64 THEN 'group_limit' END FROM ${capture} WHERE id=1 AND group_id IS NULL;
 DELETE FROM ${capture} WHERE id=NEW.id;END`},
 ...['INSERT','UPDATE OF status'].map(event=>({id:'cursor-live-'+event.toLowerCase().split(' ')[0],sql:`CREATE TRIGGER app_cursor_live_${event==='INSERT'?'insert':'update'} AFTER ${event} ON public__stream
 WHEN NEW.status='live' AND NEW.is_hidden=0 ${event==='INSERT'?'':"AND OLD.status IS NOT NEW.status"} AND ${enabled}
 BEGIN INSERT INTO ${capture}(id,stream_id)VALUES(1,NEW.id);END`})),
 ...cursorDispatchSchemaStatements,...cursorWriterSchemaStatements,
];
