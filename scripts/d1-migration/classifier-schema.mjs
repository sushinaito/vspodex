import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
const uuid="(lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6))))";
const p=key=>`json_extract(NEW.input,'$.${key}')`;
const f=(name,key)=>`json_extract(${name}.value,'$.${key}')`;
const fresh=`NOT EXISTS(SELECT 1 FROM app_classify_operation WHERE id=NEW.id)`;
const shifted=(value,delta)=>`(strftime('%Y-%m-%dT%H:%M:%f',${value},'${delta}')||'000Z')`;
export const classifierSchemaStatements=[
 {id:'classifier-revision',sql:`CREATE TABLE app_classify_revision(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL,catalog_revision INTEGER NOT NULL DEFAULT 0 CHECK(catalog_revision BETWEEN 0 AND 9007199254740991),graph_revision INTEGER NOT NULL DEFAULT 0 CHECK(graph_revision BETWEEN 0 AND 9007199254740991)) STRICT`},
 {id:'classifier-revision-initial',sql:`INSERT INTO app_classify_revision(id,generation)VALUES(1,${uuid})`},
 {id:'classifier-operation',sql:`CREATE TABLE app_classify_operation(id TEXT PRIMARY KEY NOT NULL,request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),input TEXT CHECK(input IS NULL OR json_valid(input)),result TEXT CHECK(result IS NULL OR (json_valid(result) AND length(CAST(result AS BLOB))<=8192)),expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT ${clock}) STRICT`},
 {id:'classifier-operation-expiry',sql:'CREATE INDEX app_classify_operation_expiry ON app_classify_operation(expires_at)'},
 {id:'classifier-operation-validate',sql:`CREATE TRIGGER app_classify_operation_validate BEFORE INSERT ON app_classify_operation BEGIN
  SELECT CASE WHEN NEW.input IS NULL OR length(CAST(NEW.input AS BLOB))>1048576 OR json_array_length(NEW.input,'$.collaborators')>128 OR coalesce(json_array_length(NEW.input,'$.group.members'),0)>1001 THEN RAISE(ABORT,'classifier command bound') END;
  SELECT CASE WHEN length(NEW.id)<>36 OR substr(NEW.id,15,1)<>'7' OR substr(replace(NEW.id,'-',''),1,12) IS NOT printf('%012x',cast(unixepoch(${p('issuedAt')})*1000 AS INTEGER)+cast(substr(${p('issuedAt')},21,3) AS INTEGER)) THEN RAISE(ABORT,'invalid classifier operation time') END;
  SELECT CASE WHEN NEW.expires_at IS NOT ${shifted(p('issuedAt'),'+10 minutes')} OR NEW.expires_at<=${clock} OR ${p('issuedAt')}>${shifted(clock,'+5 seconds')} THEN RAISE(ABORT,'expired classifier command') END;
  SELECT CASE WHEN ${fresh} AND (${p('issuedAt')}<${shifted(clock,'-15 seconds')} OR NOT EXISTS(SELECT 1 FROM app_classify_revision WHERE id=1 AND generation=${p('generation')} AND catalog_revision=${p('catalogRevision')} AND graph_revision=${p('graphRevision')})) THEN RAISE(ABORT,'stale classifier revision or expired preparation') END;
  SELECT CASE WHEN ${fresh} AND (SELECT count(*) FROM app_classify_operation)>=4096 THEN RAISE(ABORT,'classifier receipt capacity') END;
 END`},
 {id:'classifier-operation-apply',sql:`CREATE TRIGGER app_classify_operation_apply AFTER INSERT ON app_classify_operation BEGIN
  INSERT INTO public__stream_classification(stream_id,stream_type,game_canonical,resolved_topic_slug,confidence,model,raw_json,classified_at)
   VALUES(${p('streamId')},${p('classification.streamType')},${p('classification.game.canonicalName')},${p('resolvedSlug')},${p('confidence')},${p('usedModel')},${p('classification')},${clock}) ON CONFLICT(stream_id) DO NOTHING;
  INSERT INTO public__stream_collaborator(stream_id,raw_name,matched_channel_id,external_streamer_id,match_score,confidence,review_status,source,created_at)
   SELECT ${p('streamId')},${f('c','rawName')},${f('c','matchedChannelId')},${f('c','externalStreamerId')},${f('c','matchScore')},${f('c','confidence')},${f('c','reviewStatus')},'llm',${clock} FROM json_each(NEW.input,'$.collaborators') c WHERE true ORDER BY cast(c.key AS INTEGER) ON CONFLICT(stream_id,raw_name) DO NOTHING;
  INSERT INTO public__stream_event(id,slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at)
   SELECT ${p('group.eventId')},${p('group.create.slug')},${p('group.create.title')},${p('group.create.tag')},${p('group.create.method')},${p('group.create.startsAt')},NULL,${clock},${clock} WHERE json_type(NEW.input,'$.group.create')='object';
  INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason,added_at)
   SELECT value,${p('group.eventId')},${p('group.reason')},${clock} FROM json_each(NEW.input,'$.group.members') WHERE true ON CONFLICT(stream_id) DO NOTHING;
  UPDATE public__stream_event SET starts_at=(SELECT min(coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at)) FROM public__stream_event_stream es JOIN public__stream s ON s.id=es.stream_id WHERE es.event_id=${p('group.eventId')}),
   ends_at=(SELECT CASE WHEN min(s.status='ended')=1 THEN max(coalesce(s.actual_end_at,s.scheduled_start_at,s.created_at)) ELSE NULL END FROM public__stream_event_stream es JOIN public__stream s ON s.id=es.stream_id WHERE es.event_id=${p('group.eventId')}),updated_at=${clock} WHERE id=${p('group.eventId')};
  UPDATE app_classify_operation SET result=${p('result')},input=NULL WHERE id=NEW.id;
 END`},
];
// These narrow revisions are maintained for every writer, not just this caller.
// Viewer/poll timestamps and unchanged values must not invalidate a plan/cache.
const watched={
 channel:['catalog_revision',['id','display_name','slug','aliases','is_active','x_handle','sub_x_handle']],
 channel_platform_link:['catalog_revision',['channel_id','platform_handle']],
 external_streamer:['catalog_revision',['id','display_name','raw_name','aliases','platform_handle','review_status']],
 stream:['graph_revision',['id','channel_id','title','description','game_name_raw','status','is_hidden','created_at','actual_start_at','scheduled_start_at','actual_end_at']],
 stream_classification:['graph_revision',['stream_id','stream_type','game_canonical','resolved_topic_slug','confidence','model','raw_json','classified_at']],
 stream_collaborator:['graph_revision',['stream_id','raw_name','matched_channel_id','external_streamer_id','match_score','confidence','review_status','source']],
 stream_event:['graph_revision',['id','slug','title','event_tag','detection_method','starts_at','ends_at']],
 stream_event_stream:['graph_revision',['stream_id','event_id','added_reason','added_at']],
};
for(const [table,[counter,columns]]of Object.entries(watched)) for(const op of ['INSERT','UPDATE','DELETE']) {
 const id=`classifier-revision-${table}-${op}`;
 const conditions=op==='UPDATE'?['('+columns.map(c=>`OLD.${c} IS NOT NEW.${c}`).join(' OR ')+')']:[];
 // The name catalog projects approved external identities only. Approval or
 // removal still invalidates it; pending/rejected maintenance does not.
 if(table==='external_streamer') conditions.push(op==='INSERT'?"NEW.review_status='approved'":op==='DELETE'?"OLD.review_status='approved'":"(OLD.review_status='approved' OR NEW.review_status='approved')");
 classifierSchemaStatements.push({id,sql:`CREATE TRIGGER app_classify_${table}_${op} AFTER ${op}${op==='UPDATE'?' OF '+columns.join(','):''} ON public__${table}${conditions.length?' WHEN '+conditions.join(' AND '):''} BEGIN UPDATE app_classify_revision SET ${counter}=${counter}+1 WHERE id=1;END`});
}
