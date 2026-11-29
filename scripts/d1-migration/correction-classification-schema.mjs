import {jsonbCanonicalBytes,jsonbEqual} from './jsonb-sql.mjs';
import {legacyStatusScope} from './correction-scope.mjs';
const table='app_correction_classification';
const arg=path=>`json_extract(request,'$.${path}')`,req=path=>`(SELECT ${arg(path)} FROM ${table} WHERE id=1)`;
const hostFor=scope=>`SELECT s.id,r.host_revision FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_correction_revision r ON r.stream_id=s.id WHERE s.id=${req('stream_id')} AND ${scope('s')} AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'`;
const host=hostFor(legacyStatusScope);
const current=`SELECT sc.*,r.classification_revision FROM public__stream_classification sc JOIN app_correction_revision r ON r.stream_id=sc.stream_id WHERE sc.stream_id=${req('stream_id')} AND length(CAST(sc.stream_type AS BLOB))<=40 AND coalesce(length(CAST(sc.game_canonical AS BLOB)),0)<=400 AND coalesce(length(CAST(sc.resolved_topic_slug AS BLOB)),0)<=200`;
const same=['stream_type','game_canonical','resolved_topic_slug'].map(k=>`${k} IS ${req('value.'+k)}`).join(' AND ');
/** Scope-bearing classification triggers; see correctionToolScopedStatements. */
const scopedApply=host=>[
 {id:'correction-classification-apply',sql:`CREATE TRIGGER app_correction_classification_apply AFTER INSERT ON ${table} BEGIN
 UPDATE ${table} SET status=CASE WHEN NOT EXISTS(${host}) THEN 'out_of_scope'
 WHEN(SELECT host_revision FROM (${host})) IS NOT ${req('host_revision')} THEN 'stale'
 WHEN NOT EXISTS(SELECT 1 FROM (${current}) WHERE classification_revision=${req('expected_revision')}) THEN 'stale'
 WHEN EXISTS(SELECT 1 FROM (${current}) WHERE ${same}) THEN 'unchanged'
 WHEN NOT EXISTS(SELECT 1 FROM public__stream_classification WHERE ${same}) THEN 'unknown_mapping' ELSE 'pending' END WHERE id=1;
 UPDATE ${table} SET next_raw=(SELECT next_raw FROM app_correction_classification_audit) WHERE id=1 AND status='pending';
 UPDATE ${table} SET status='audit_limit' WHERE id=1 AND status='pending' AND next_raw IS NULL;
 UPDATE public__stream_classification SET stream_type=${req('value.stream_type')},game_canonical=${req('value.game_canonical')},resolved_topic_slug=${req('value.resolved_topic_slug')},raw_json=(SELECT next_raw FROM ${table} WHERE id=1)
 WHERE stream_id=${req('stream_id')} AND(SELECT status FROM ${table} WHERE id=1)='pending';
 UPDATE ${table} SET changed=changes(),status=CASE WHEN changes()=1 THEN 'applied' ELSE 'audit_limit' END WHERE id=1 AND status='pending';END`},
 {id:'correction-classification-finish',sql:`CREATE TRIGGER app_correction_classification_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NEW.final_ms>=NEW.started_ms+3000 OR NEW.status='pending' OR NEW.changed NOT IN(0,1) THEN RAISE(ABORT,'Classification correction expired or incomplete') END;
 SELECT CASE WHEN NEW.status='applied' AND NOT EXISTS(SELECT 1 FROM (${host}) WHERE host_revision=${req('host_revision')}) THEN RAISE(ABORT,'Host changed; classification rolled back') END;
 DELETE FROM ${table} WHERE id=NEW.id;END`},
];
export const correctionClassificationScopedStatements=scope=>scopedApply(hostFor(scope));
export const correctionClassificationSchemaStatements=[
 {id:'correction-mapping-index',sql:'CREATE INDEX app_correction_mapping_lookup ON public__stream_classification(stream_type,game_canonical,resolved_topic_slug)'},
 {id:'correction-classification-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=16384),started_ms INTEGER NOT NULL,final_ms INTEGER,status TEXT NOT NULL DEFAULT 'pending',changed INTEGER NOT NULL DEFAULT 0,next_raw TEXT) STRICT`},
 // The potentially wide old audit remains an expression over the one source row.
 // Only a <=16KiB canonical candidate is ever stored in the temporary command.
 {id:'correction-classification-audit',sql:`CREATE VIEW app_correction_classification_audit AS
 WITH source AS MATERIALIZED(SELECT sc.raw_json,json_object('by','grok-second-pass','at',${req('audit_at')},'reason',${req('reason')},'previous',json_object('stream_type',sc.stream_type,'game_canonical',sc.game_canonical,'resolved_topic_slug',sc.resolved_topic_slug)) override_raw
 FROM public__stream_classification sc WHERE sc.stream_id=${req('stream_id')} AND(SELECT status FROM ${table} WHERE id=1)='pending'
 AND json_type(sc.raw_json)='object' AND(json_type(sc.raw_json,'$.manual_override_history') IS NULL OR json_type(sc.raw_json,'$.manual_override_history')='array')),
 parts AS MATERIALIZED(SELECT json_remove(raw_json,'$.manual_override','$.manual_override_history') base_raw,
 coalesce(raw_json -> '$.manual_override_history','[]') history_raw,raw_json -> '$.manual_override' previous_raw,override_raw FROM source),
 sizes AS MATERIALIZED(SELECT *,${jsonbCanonicalBytes('base_raw')}+${jsonbCanonicalBytes('history_raw')}+2*${jsonbCanonicalBytes('override_raw')}+46+
 CASE WHEN base_raw='{}' THEN 2 ELSE 4 END+CASE WHEN json_array_length(history_raw)>0 THEN 2 ELSE 0 END core_bytes FROM parts),
 dedup AS MATERIALIZED(SELECT *,CASE WHEN core_bytes<=16384 AND previous_raw IS NOT NULL THEN
 CASE WHEN history_raw -> '$[#-1]' IS NULL THEN 1 ELSE NOT ${jsonbEqual('previous_raw',"(history_raw -> '$[#-1]')")} END ELSE 0 END append_previous FROM sizes),
 accepted AS(SELECT *,CASE WHEN core_bytes<=16384 THEN core_bytes+CASE WHEN append_previous THEN ${jsonbCanonicalBytes('previous_raw')}+2 ELSE 0 END END final_bytes FROM dedup)
 SELECT CASE WHEN final_bytes<=16384 THEN json_set(base_raw,'$.manual_override',json(override_raw),'$.manual_override_history',
 json_insert(CASE WHEN append_previous THEN json_insert(history_raw,'$[#]',json(previous_raw)) ELSE history_raw END,'$[#]',json(override_raw))) END next_raw FROM accepted`},
 ...scopedApply(host),
];
