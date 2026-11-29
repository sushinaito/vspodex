import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS as ms} from './youtube-admission-schema.mjs';
import {liveShift as shift} from './external-live-observation-schema.mjs';

const p=key=>"json_extract(NEW.request,'$."+key+"')";
const phase=p('phase'),request="(SELECT request FROM app_collab_maintenance WHERE id=1)";
const currentPhase="(SELECT phase FROM app_collab_maintenance WHERE id=1)";
const anchor=alias=>'coalesce('+alias+'.actual_start_at,'+alias+'.scheduled_start_at,'+alias+'.created_at)';
const end=alias=>'coalesce('+alias+'.actual_end_at,'+shift(anchor(alias),'+6 hours')+')';
const overlap=(a,b)=>a+'.anchor_at<'+b+'.end_at AND '+b+'.anchor_at<'+a+'.end_at AND '+a+'.anchor_at BETWEEN '+shift(b+'.anchor_at','-6 hours')+' AND '+shift(b+'.anchor_at','+6 hours');
const noOther=(event,stream,channel)=>'NOT EXISTS(SELECT 1 FROM public__stream_event_stream sibling_member JOIN public__stream sibling ON sibling.id=sibling_member.stream_id WHERE sibling_member.event_id='+event+' AND sibling.channel_id='+channel+' AND sibling.id<>'+stream+')';
const members="event_sizes AS(SELECT m.event_id,count(DISTINCT s.channel_id) nch FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id JOIN public__stream_event e ON e.id=m.event_id WHERE e.ends_at IS NULL GROUP BY m.event_id),"+
 "member_streams AS(SELECT m.event_id,m.stream_id,s.channel_id,"+anchor('s')+" anchor_at,"+end('s')+" end_at FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id JOIN public__stream_event e ON e.id=m.event_id JOIN event_sizes es ON es.event_id=m.event_id WHERE e.ends_at IS NULL AND es.nch<=6)";
const orphans="SELECT s.id stream_id,s.channel_id,"+anchor('s')+" anchor_at,"+end('s')+" end_at FROM public__stream s WHERE s.status IN ('live','scheduled') AND s.is_hidden=0 AND NOT EXISTS(SELECT 1 FROM public__stream_event_stream m WHERE m.stream_id=s.id)";
const forward="WITH "+members+",orphans AS("+orphans+"),candidates AS(SELECT o.stream_id,em.event_id,count(DISTINCT sc.matched_channel_id) score FROM orphans o JOIN public__stream_collaborator sc ON sc.stream_id=o.stream_id AND sc.review_status='approved' AND sc.matched_channel_id IS NOT NULL JOIN member_streams em ON em.channel_id=sc.matched_channel_id WHERE "+overlap('o','em')+" GROUP BY o.stream_id,em.event_id HAVING count(DISTINCT sc.matched_channel_id)>=2),ranked AS(SELECT *,row_number() OVER(PARTITION BY stream_id ORDER BY score DESC,event_id) pick FROM candidates) SELECT stream_id,event_id,score FROM ranked WHERE pick=1 ORDER BY stream_id LIMIT 1025";
const reverse="WITH "+members+",orphans AS("+orphans+"),event_channels AS(SELECT DISTINCT event_id,channel_id FROM member_streams),"+
 "trusted_members AS(SELECT m.event_id,m.stream_id,m.channel_id,m.anchor_at,m.end_at FROM member_streams m JOIN public__stream_collaborator sc ON sc.stream_id=m.stream_id AND sc.review_status='approved' AND sc.matched_channel_id IS NOT NULL JOIN event_channels ec ON ec.event_id=m.event_id AND ec.channel_id=sc.matched_channel_id AND ec.channel_id<>m.channel_id GROUP BY m.event_id,m.stream_id,m.channel_id,m.anchor_at,m.end_at HAVING count(DISTINCT sc.matched_channel_id)>=2),"+
 "candidates AS(SELECT o.stream_id,tm.event_id,count(DISTINCT tm.channel_id) score FROM orphans o JOIN public__stream_collaborator sc ON sc.matched_channel_id=o.channel_id AND sc.review_status='approved' JOIN trusted_members tm ON tm.stream_id=sc.stream_id AND tm.channel_id<>o.channel_id AND "+overlap('o','tm')+" WHERE "+noOther('tm.event_id','o.stream_id','o.channel_id')+" GROUP BY o.stream_id,tm.event_id),"+
 "ranked AS(SELECT *,row_number() OVER(PARTITION BY stream_id ORDER BY score DESC,event_id) pick FROM candidates) SELECT stream_id,event_id,score FROM ranked WHERE pick=1 ORDER BY stream_id LIMIT 1025";
function timing(eventId,gate='1'){
 const from=' FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id='+eventId;
 return 'UPDATE public__stream_event SET starts_at=(SELECT min('+anchor('s')+')'+from+"),ends_at=(SELECT CASE WHEN min(s.status='ended')=1 THEN max(coalesce(s.actual_end_at,s.scheduled_start_at,s.created_at)) END"+from+'),updated_at='+clock+' WHERE id='+eventId+' AND '+gate+';';
}
const known="WITH refs AS(SELECT value r FROM json_each("+p('refs')+")),matched AS("+
 "SELECT json_extract(r,'$.streamId') stream_id,json_extract(r,'$.rawName') raw_name,e.id external_id,"+
 "row_number() OVER(PARTITION BY json_extract(r,'$.streamId'),e.id ORDER BY json_extract(r,'$.rawName') COLLATE BINARY) pick "+
 "FROM refs JOIN app_external_identity_key k ON ("+
 "(k.lane IN ('platform_handle','secondary_handle') AND k.value=json_extract(r,'$.handleKey')) OR "+
 "(k.lane IN ('platform_channel_id','secondary_channel_id') AND k.value=json_extract(r,'$.channelKey'))) "+
 "JOIN public__external_streamer e ON e.id=k.owner_id AND e.review_status='approved' "+
 "AND ((e.platform=json_extract(r,'$.platform') AND (k.lane='platform_handle' OR (k.lane='platform_channel_id' AND e.platform_channel_id=json_extract(r,'$.platformChannelId')))) "+
 "OR (e.secondary_platform=json_extract(r,'$.platform') AND (k.lane='secondary_handle' OR (k.lane='secondary_channel_id' AND e.secondary_channel_id=json_extract(r,'$.platformChannelId'))))) "+
 "JOIN public__stream host ON host.id=json_extract(r,'$.streamId') "+
 "WHERE NOT EXISTS(SELECT 1 FROM public__channel_platform_link l WHERE l.channel_id=host.channel_id AND l.platform=json_extract(r,'$.platform') "+
 "AND ((json_extract(r,'$.platformHandle') IS NOT NULL AND l.platform_handle GLOB json_extract(r,'$.handleGlob')) OR (json_extract(r,'$.platformChannelId') IS NOT NULL AND l.platform_channel_id=json_extract(r,'$.platformChannelId'))))) "+
 "SELECT stream_id,raw_name,external_id,1,'approved','regex' FROM matched m WHERE pick=1 AND NOT EXISTS(SELECT 1 FROM public__stream_collaborator sc WHERE sc.stream_id=m.stream_id AND sc.external_streamer_id=m.external_id) ORDER BY stream_id,external_id,raw_name COLLATE BINARY";

export const collaboratorMaintenanceSchemaStatements=[
 {id:'collaborator-maintenance-command',sql:"CREATE TABLE app_collab_maintenance(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=1048576),phase TEXT GENERATED ALWAYS AS(json_extract(request,'$.phase')) STORED,started_ms INTEGER,final_ms INTEGER,applied INTEGER NOT NULL DEFAULT 0,last_inserted INTEGER NOT NULL DEFAULT 0) STRICT"},
 {id:'collaborator-maintenance-candidates',sql:"CREATE TABLE app_collab_maintenance_candidate(stream_id TEXT PRIMARY KEY,event_id TEXT NOT NULL,score INTEGER NOT NULL) STRICT"},
 {id:'collaborator-maintenance-action',sql:"CREATE TABLE app_collab_maintenance_action(ordinal INTEGER PRIMARY KEY,stream_id TEXT NOT NULL,event_id TEXT NOT NULL,reason TEXT NOT NULL,event TEXT CHECK(event IS NULL OR json_valid(event))) STRICT"},
 {id:'collaborator-maintenance-apply-action',sql:"CREATE TRIGGER app_collab_maintenance_apply_action AFTER INSERT ON app_collab_maintenance_action BEGIN "+
  "INSERT INTO public__stream_event(id,slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at) SELECT NEW.event_id,"+
   "coalesce((WITH RECURSIVE numbers(n) AS(SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<999),slugs AS(SELECT n,json_extract(NEW.event,'$.slug')||CASE WHEN n=1 THEN '' ELSE '-'||n END slug FROM numbers) SELECT slug FROM slugs WHERE NOT EXISTS(SELECT 1 FROM public__stream_event e WHERE e.slug=slugs.slug) ORDER BY n LIMIT 1),json_extract(NEW.event,'$.slug')||'-'||json_extract("+request+",'$.slugFallbackMs')),"+
   "json_extract(NEW.event,'$.title'),NULL,'collab_overlap',json_extract(NEW.event,'$.startsAt'),NULL,"+clock+','+clock+" WHERE NEW.event IS NOT NULL;"+
  "INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason) SELECT NEW.stream_id,NEW.event_id,NEW.reason WHERE "+currentPhase+"<>'reverse' OR EXISTS(SELECT 1 FROM public__stream target JOIN public__stream_event e ON e.id=NEW.event_id WHERE target.id=NEW.stream_id AND e.ends_at IS NULL AND target.status IN ('live','scheduled') AND target.is_hidden=0 AND "+noOther('NEW.event_id','NEW.stream_id','target.channel_id')+") ON CONFLICT(stream_id) DO NOTHING;"+
  "UPDATE app_collab_maintenance SET last_inserted=changes(),applied=applied+changes() WHERE id=1;"+
  timing('NEW.event_id','(SELECT last_inserted FROM app_collab_maintenance WHERE id=1)=1')+"END"},
 {id:'collaborator-maintenance-admit',sql:"CREATE TRIGGER app_collab_maintenance_admit AFTER INSERT ON app_collab_maintenance BEGIN "+
  "SELECT CASE WHEN coalesce("+phase+" IN ('pair','forward','reverse','timing','known'),0)=0 OR NOT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id="+p('profile')+") THEN RAISE(ABORT,'maintenance profile or phase') END;"+
  "UPDATE app_collab_maintenance SET started_ms="+ms+" WHERE id=1;"+
  "SELECT CASE WHEN "+phase+"='pair' AND (coalesce(json_array_length("+p('actions')+"),1025)>1024 OR NOT EXISTS(SELECT 1 FROM app_classify_revision WHERE id=1 AND generation="+p('generation')+" AND graph_revision="+p('revision')+")) THEN RAISE(ABORT,'stale maintenance graph or action bound') END;"+
  "INSERT INTO app_collab_maintenance_action(ordinal,stream_id,event_id,reason,event) SELECT CAST(key AS INTEGER),json_extract(value,'$.streamId'),json_extract(value,'$.eventId'),json_extract(value,'$.reason'),json_extract(value,'$.event') FROM json_each("+p('actions')+") WHERE "+phase+"='pair' ORDER BY CAST(key AS INTEGER);"+
  // Materialize every candidate before action triggers modify membership.
  "INSERT INTO app_collab_maintenance_candidate(stream_id,event_id,score) SELECT * FROM("+forward+") WHERE "+phase+"='forward';"+
  "INSERT INTO app_collab_maintenance_candidate(stream_id,event_id,score) SELECT * FROM("+reverse+") WHERE "+phase+"='reverse';"+
  "SELECT CASE WHEN (SELECT count(*) FROM app_collab_maintenance_candidate)>1024 THEN RAISE(ABORT,'maintenance candidate bound') END;"+
  "INSERT INTO app_collab_maintenance_action(ordinal,stream_id,event_id,reason) SELECT row_number() OVER(ORDER BY stream_id),stream_id,event_id,CASE WHEN "+phase+"='reverse' THEN 'reverse_named:'||score||'_trusted' ELSE 'collab_overlap_existing:'||score||'_shared' END FROM app_collab_maintenance_candidate ORDER BY stream_id;"+
  timing(p('eventId'),phase+"='timing'")+
  "SELECT CASE WHEN "+phase+"='known' AND (coalesce(json_array_length("+p('refs')+"),251)>250 OR length(CAST(NEW.request AS BLOB))>262144) THEN RAISE(ABORT,'known external reference bound') END;"+
  "INSERT INTO public__stream_collaborator(stream_id,raw_name,external_streamer_id,confidence,review_status,source) SELECT * FROM("+known+") WHERE "+phase+"='known' ON CONFLICT(stream_id,raw_name) DO NOTHING;"+
  "UPDATE app_collab_maintenance SET applied=changes() WHERE id=1 AND phase='known';END"},
 {id:'collaborator-maintenance-final',sql:"CREATE TRIGGER app_collab_maintenance_final AFTER UPDATE OF final_ms ON app_collab_maintenance BEGIN "+
  "SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.started_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms-NEW.started_ms>=5000 THEN RAISE(ABORT,'expired collaborator maintenance') END;"+
  "DELETE FROM app_collab_maintenance_action;DELETE FROM app_collab_maintenance_candidate;DELETE FROM app_collab_maintenance WHERE id=1;END"}
];
