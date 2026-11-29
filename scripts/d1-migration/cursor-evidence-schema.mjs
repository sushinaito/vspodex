import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
import {liveShift} from './external-live-observation-schema.mjs';
export const cursorEvidenceSourceFingerprints={reserve_cursor_reverse_evidence:'0748b5ccca54e44a49c226af48e3e075'};
const table='app_cursor_evidence',req=k=>`json_extract(request,'$.${k}')`;
const timestamp=ms=>`(strftime('%Y-%m-%dT%H:%M:%f',(${ms})/1000.0,'unixepoch')||'000Z')`;
const owned=stamp=>`EXISTS(SELECT 1 FROM cursor_review__batches b WHERE b.id=${req('batch_id')} AND b.owner_id=${req('owner_id')}
 AND b.state='running' AND b.lease_until>${stamp} AND EXISTS(SELECT 1 FROM json_each(b.stream_ids) member WHERE member.value=${req('stream_id')}))`;
/** Private transient command. Ownership, scope and the existing shared lookup
 * debit commit together; callers receive no provider or editorial authority.
 */
export const cursorEvidenceSchemaStatements=[
 {id:'cursor-evidence-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),
 request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=1024),started_ms INTEGER,stamp TEXT,
 eligible INTEGER NOT NULL DEFAULT 0 CHECK(eligible IN(0,1)),
 wire TEXT CHECK(wire IN('admitted','out_of_scope','lookup_budget_denied')),final_ms INTEGER) STRICT`},
 {id:'cursor-evidence-apply',sql:`CREATE TRIGGER app_cursor_evidence_apply AFTER INSERT ON ${table} BEGIN
 UPDATE ${table} SET started_ms=${YOUTUBE_CLOCK_MS} WHERE id=1;
 UPDATE ${table} SET stamp=${timestamp('started_ms')} WHERE id=1;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE
  coalesce(${req('role')},'') NOT IN('cursor_batch_reviewer','grok_second_pass')
  OR (${req('role')}='grok_second_pass' AND (${req('batch_id')} IS NOT NULL OR ${req('owner_id')} IS NOT NULL)))
  THEN RAISE(ABORT,'Unsupported Cursor evidence authority') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${req('role')}='cursor_batch_reviewer' AND NOT ${owned('stamp')})
  THEN RAISE(ABORT,'Cursor evidence ownership missing,expired or out of batch') END;
 UPDATE ${table} SET eligible=EXISTS(SELECT 1 FROM public__stream s JOIN public__channel c ON c.id=s.channel_id
  WHERE s.id=${req('stream_id')} AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'
  AND s.status IN('live','scheduled','ended') AND coalesce(s.actual_start_at,s.scheduled_start_at)
   BETWEEN ${liveShift('stamp','-24 hours')} AND ${liveShift('stamp','+24 hours')}) WHERE id=1;
 INSERT INTO app_youtube_feature(id,request) SELECT 1,json_object('kind','lookup','valid',1,'calendar',json(${req('calendar')}))
  FROM ${table} WHERE id=1 AND eligible=1;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE eligible=1)
  AND coalesce((SELECT wire FROM app_youtube_feature WHERE id=1),'') NOT IN('true','false')
  THEN RAISE(ABORT,'Missing Cursor lookup receipt') END;
 UPDATE ${table} SET wire=CASE WHEN eligible=0 THEN 'out_of_scope'
  WHEN (SELECT wire FROM app_youtube_feature WHERE id=1)='true' THEN 'admitted' ELSE 'lookup_budget_denied' END WHERE id=1;
 END`},
 {id:'cursor-evidence-finish',sql:`CREATE TRIGGER app_cursor_evidence_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+3000
  THEN RAISE(ABORT,'Expired Cursor evidence command') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${req('role')}='cursor_batch_reviewer' AND NOT ${owned(timestamp('final_ms'))})
  THEN RAISE(ABORT,'Expired Cursor evidence owner') END;
 UPDATE app_youtube_feature SET final_ms=NEW.final_ms WHERE id=1;
 DELETE FROM ${table} WHERE id=NEW.id;
 END`},
];
